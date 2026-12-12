"""Small authenticated mobile gateway; TiDB credentials stay on the Pi."""
import argparse,base64,hmac,json,mimetypes,os,secrets,ssl,sys,threading
from datetime import datetime,timezone,timedelta,date
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote,urlparse

ROOT=Path(__file__).resolve().parent
WEB=ROOT/'mobile'
DATA=Path(os.environ.get('PORK_POS_DATA',str(ROOT/'data'/'live'))).resolve()
CONFIG=Path(os.environ.get('PORK_POS_CONFIG',str(ROOT/'config-tidb.json'))).resolve()
TOKEN_PATH=Path(os.environ.get('PORK_POS_MOBILE_TOKEN',str(DATA/'mobile-token'))).resolve()
LOCK=threading.Lock()
SESSIONS={}
SESSION_LOCK=threading.Lock()
TOKEN_VALUE_ENV='PORK_POS_MOBILE_TOKEN_VALUE'

def mobile_token():
    value=os.environ.get(TOKEN_VALUE_ENV,'').strip()
    if value:return value
    if TOKEN_PATH.is_file():return TOKEN_PATH.read_text(encoding='utf-8').strip()
    return ''

def read_config():
    cfg=json.loads(CONFIG.read_text(encoding='utf-8'))
    if cfg.get('database',{}).get('driver')!='tidb':raise RuntimeError('Mobile API must use the existing TiDB configuration.')
    return cfg

def create_store():
    from existing_store import open_store
    cfg=read_config();return cfg,open_store(cfg['database'],DATA/'cloud-journal.sqlite3',False)

def json_bytes(obj):return json.dumps(obj,ensure_ascii=False,separators=(',',':')).encode('utf-8')

class Handler(BaseHTTPRequestHandler):
    server_version='PorkPOSMobile/1.0'
    def log_message(self,format,*args):print('%s - %s'%(self.client_address[0],format%args),flush=True)
    def write_headers(self,status=200,content='application/json; charset=utf-8',length=None):
        self.send_response(status);self.send_header('Content-Type',content);self.send_header('X-Content-Type-Options','nosniff');self.send_header('Referrer-Policy','no-referrer');self.send_header('Cache-Control','no-store' if self.path.startswith('/api/') else 'public, max-age=300')
        allowed=os.environ.get('PORK_POS_ALLOWED_ORIGIN','').strip();origin=self.headers.get('Origin','')
        if allowed and origin==allowed:self.send_header('Access-Control-Allow-Origin',allowed);self.send_header('Vary','Origin')
        elif not allowed:self.send_header('Access-Control-Allow-Origin','*')
        self.send_header('Access-Control-Allow-Headers','Authorization, Content-Type');self.send_header('Access-Control-Allow-Methods','GET, POST, OPTIONS');self.send_header('Service-Worker-Allowed','/')
        if length is not None:self.send_header('Content-Length',str(length))
        self.end_headers()
    def send_json(self,status,obj):
        body=json_bytes(obj);self.write_headers(status,length=len(body));self.wfile.write(body)
    def do_OPTIONS(self):self.write_headers(204,length=0)
    def bearer(self):
        supplied=self.headers.get('Authorization','')
        return supplied[7:] if supplied.startswith('Bearer ') else ''
    def identity(self):
        supplied=self.bearer();expected=mobile_token()
        if expected and hmac.compare_digest(supplied,expected):return {'role':'legacy','user_name':'mobile token'}
        now=datetime.now(timezone.utc)
        with SESSION_LOCK:
            session=SESSIONS.get(supplied)
            if session and session['expires']>now:return dict(session['user'])
            if session:SESSIONS.pop(supplied,None)
        return None
    def authorized(self):return self.identity() is not None
    def do_GET(self):
        if self.path.startswith('/api/'):
            user=self.identity()
            if not user:return self.send_json(401,{'error':'กรุณาเข้าสู่ระบบใหม่'})
            path=urlparse(self.path).path
            if path=='/api/health':return self.send_json(200,{'ok':True})
            if path=='/api/me':return self.send_json(200,{'user':user})
            if path=='/api/catalog':return self.catalog()
            if path=='/api/dashboard':
                if user.get('role')!='employer':return self.send_json(403,{'error':'รายงานยอดขายสำหรับนายจ้างเท่านั้น'})
                return self.dashboard()
            return self.send_json(404,{'error':'ไม่พบ API'})
        path=urlparse(self.path).path
        if path in ('/','/mobile'):path='/mobile/'
        if not path.startswith('/mobile/'):return self.send_json(404,{'error':'ไม่พบหน้า'})
        relative=unquote(path[len('/mobile/'):]) or 'index.html'
        target=(WEB/relative).resolve()
        if not target.is_relative_to(WEB.resolve()) or not target.is_file():return self.send_json(404,{'error':'ไม่พบไฟล์'})
        content=target.read_bytes();kind=mimetypes.guess_type(str(target))[0] or 'application/octet-stream'
        if target.suffix=='.webmanifest':kind='application/manifest+json'
        self.write_headers(200,kind,len(content));self.wfile.write(content)
    def catalog(self):
        store=None
        try:
            cfg,store=create_store();products=store.products();users=store.users()
            user_cfg=cfg['database'].get('mapping',{}).get('user_id')
            clean_users=[{'user_id':u['user_id'],'user_name':u['user_name']} for u in users]
            return self.send_json(200,{'products':[{'id':p['id'],'name':p['name'],'price':p['price'],'stock':p['stock'],'img':p.get('img'),'type_id':p.get('type_id')} for p in products],'users':clean_users,'user_id':user_cfg,'sale_photo_required':bool(cfg['database'].get('sale_extras'))})
        except Exception as exc:return self.send_json(503,{'error':'โหลดสินค้าไม่ได้: '+str(exc)})
        finally:
            if store:store.close()
    def body_json(self):
        size=int(self.headers.get('Content-Length','0'))
        if size<=0 or size>8_000_000:raise ValueError('ข้อมูลที่ส่งมีขนาดไม่ถูกต้อง')
        try:return json.loads(self.rfile.read(size))
        except (json.JSONDecodeError,UnicodeDecodeError):raise ValueError('รูปแบบข้อมูลไม่ถูกต้อง') from None
    @staticmethod
    def role_kind(value):
        role=str(value or '').strip().casefold()
        if role in ('employer','owner','admin','นายจ้าง','เจ้าของร้าน','ผู้จัดการ'):return 'employer'
        if role in ('employee','staff','cashier','ลูกจ้าง','พนักงาน'):return 'employee'
        return None
    def login(self,data):
        username=str(data.get('username','')).strip();password=str(data.get('password',''));requested=self.role_kind(data.get('role'))
        if not username or not password or not requested:return self.send_json(400,{'error':'กรอกชื่อผู้ใช้ รหัสผ่าน และเลือกประเภทบัญชี'})
        store=None
        try:
            _,store=create_store()
            rows=store.read('SELECT user_id,user_name,role FROM users WHERE user_name=%s AND password=%s LIMIT 1',(username,password))
            user=next((r for r in rows if self.role_kind(r.get('role'))==requested),None)
            if not user:return self.send_json(401,{'error':'ชื่อผู้ใช้ รหัสผ่าน หรือประเภทบัญชีไม่ถูกต้อง'})
            token=secrets.token_urlsafe(40);identity={'user_id':user['user_id'],'user_name':user['user_name'],'role':requested}
            with SESSION_LOCK:SESSIONS[token]={'user':identity,'expires':datetime.now(timezone.utc)+timedelta(hours=12)}
            return self.send_json(200,{'token':token,'expires_in':43200,'user':identity})
        except Exception as exc:return self.send_json(503,{'error':'เข้าสู่ระบบไม่ได้: '+str(exc)})
        finally:
            if store:store.close()
    def logout(self):
        with SESSION_LOCK:SESSIONS.pop(self.bearer(),None)
        return self.send_json(200,{'ok':True})
    def dashboard(self):
        store=None
        try:
            from decimal import Decimal
            cfg,store=create_store();mapping=cfg['database'].get('mapping',{})
            weight_unit=mapping.get('order_weight_unit');price_kind=mapping.get('order_price_kind')
            if weight_unit not in ('kg','gram') or price_kind not in ('line_total_baht','baht_per_gram','baht_per_kg'):
                raise ValueError('กำหนด database.mapping ของน้ำหนัก/ราคาขายให้ตรงฐานข้อมูลก่อนดูรายงาน')
            from urllib.parse import parse_qs
            params=parse_qs(urlparse(self.path).query)
            start=date.fromisoformat(params.get('from',[''])[0]);end=date.fromisoformat(params.get('to',[''])[0])
            if end<start or (end-start).days>366:raise ValueError('ช่วงวันที่ไม่ถูกต้อง (เลือกได้ไม่เกิน 367 วัน)')
            with store.connection() as db:
                with db.cursor() as c:
                    c.execute("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='orders' AND COLUMN_NAME='payment_method'")
                    has_payment=bool(c.fetchone());method_col='o.payment_method' if has_payment else 'NULL'
                    c.execute(f'''SELECT o.id AS order_id,o.created_at,{method_col} AS payment_method,
                        d.product_name,d.product_weight,d.product_price
                        FROM orders o JOIN orderdetail d ON d.order_id=o.id
                        WHERE o.created_at >= %s AND o.created_at < %s AND d.isDelete=0
                        ORDER BY o.created_at,o.id''',(start.isoformat()+' 00:00:00',(end+timedelta(days=1)).isoformat()+' 00:00:00'))
                    rows=c.fetchall()
            orders={};products={};daily={}
            for row in rows:
                order_id=str(row['order_id']);order=orders.setdefault(order_id,{'method':row.get('payment_method'),'total':Decimal('0'),'date':str(row['created_at'])[:10]})
                weight=Decimal(str(row['product_weight'] or 0));kg=weight if weight_unit=='kg' else weight/1000
                price=Decimal(str(row['product_price'] or 0))
                amount=price if price_kind=='line_total_baht' else (price*weight if price_kind=='baht_per_gram' else price*kg)
                order['total']+=amount
                name=str(row['product_name']);p=products.setdefault(name,{'name':name,'kg':Decimal('0'),'sales':Decimal('0')});p['kg']+=kg;p['sales']+=amount
                daily[order['date']]=daily.get(order['date'],Decimal('0'))+amount
            total=sum((o['total'] for o in orders.values()),Decimal('0'))
            payments={k:{'amount':Decimal('0'),'orders':0} for k in ('cash','promptpay','grab','unknown')}
            for order in orders.values():
                method=order['method'] if order['method'] in payments else 'unknown';payments[method]['amount']+=order['total'];payments[method]['orders']+=1
            stock=store.products();stock_kg=sum((Decimal(int(p['stock'])) for p in stock),Decimal('0'))/1000
            top=sorted(products.values(),key=lambda p:p['sales'],reverse=True)[:5]
            days=[];cursor=start
            while cursor<=end:
                value=daily.get(cursor.isoformat(),Decimal('0'));days.append({'date':cursor.isoformat(),'sales':float(value)});cursor+=timedelta(days=1)
            money=lambda x:round(float(x),2)
            return self.send_json(200,{'from':start.isoformat(),'to':end.isoformat(),'sales_total':money(total),'order_count':len(orders),'stock_total_kg':money(stock_kg),'stock_count':len(stock),'payment_method_available':has_payment,'payments':{k:{'amount':money(v['amount']),'orders':v['orders']} for k,v in payments.items()},'top_products':[{'name':p['name'],'kg':money(p['kg']),'sales':money(p['sales'])} for p in top],'daily':days})
        except Exception as exc:return self.send_json(503,{'error':'โหลดรายงานไม่ได้: '+str(exc)})
        finally:
            if store:store.close()
    def photo_item(self,item):
        data=item.pop('photo_data',None) or item.pop('photoData',None)
        if not data:return item
        header,payload=data.split(',',1)
        if header!='data:image/jpeg;base64':raise ValueError('รูปต้องเป็น JPEG')
        photo=base64.b64decode(payload,validate=True)
        if not 0<len(photo)<=2_000_000 or not photo.startswith(b'\xff\xd8'):raise ValueError('ขนาดหรือรูปแบบรูปไม่ถูกต้อง')
        folder=DATA/'sale-photos';folder.mkdir(parents=True,exist_ok=True)
        path=folder/(secrets.token_hex(16)+'.jpg');path.write_bytes(photo)
        item['photo_path']=str(path.resolve());item['photo_captured_at']=datetime.now(timezone.utc).isoformat();return item
    def do_POST(self):
        if not self.path.startswith('/api/'):return self.send_json(404,{'error':'ไม่พบ API'})
        path=urlparse(self.path).path
        try:data=self.body_json()
        except ValueError as exc:return self.send_json(400,{'error':str(exc)})
        if path=='/api/login':return self.login(data)
        user=self.identity()
        if not user:return self.send_json(401,{'error':'กรุณาเข้าสู่ระบบใหม่'})
        if path=='/api/logout':return self.logout()
        if user.get('role') in ('employer','employee'):
            return self.send_json(403,{'error':'บัญชีแอปนี้ไม่มีสิทธิ์แก้ไขยอดขายหรือสต็อก'})
        store=None
        try:
            cfg,store=create_store();operation=str(data.get('operation_id','')).strip()
            if not operation or len(operation)>80:raise ValueError('เลขอ้างอิงรายการไม่ถูกต้อง')
            if path=='/api/sales':
                user_id=data.get('user_id') or cfg['database'].get('mapping',{}).get('user_id')
                users={str(user['user_id']) for user in store.users()}
                if str(user_id) not in users:raise ValueError('เลือกผู้ขายที่มีอยู่ในฐานข้อมูลก่อน')
                method=data.get('method');items=data.get('items')
                if method not in ('cash','grab','promptpay') or not isinstance(items,list) or not items:raise ValueError('วิธีชำระเงินหรือรายการสินค้าไม่ถูกต้อง')
                safe_items=[]
                for raw in items:
                    item=dict(raw);item_id=item.get('id')
                    product=next((p for p in store.products() if str(p['id'])==str(item_id)),None)
                    if not product:raise ValueError('ไม่พบสินค้า '+str(item_id))
                    grams=int(item.get('grams',0));price=int(item.get('price',0))
                    if grams<=0 or price<=0:raise ValueError('น้ำหนักหรือราคาไม่ถูกต้อง')
                    item.update({'id':product['id'],'name':product['name'],'grams':grams,'price':price})
                    if cfg['database'].get('sale_extras'):item=self.photo_item(item)
                    else:item.pop('photo_data',None);item.pop('photoData',None)
                    safe_items.append(item)
                store.config['mapping']=dict(store.config.get('mapping',{}),user_id=user_id)
                received=data.get('received')
                result=store.checkout(operation,safe_items,method,int(received) if received is not None else None,str(data.get('grab_order','')),method=='promptpay',created_at=data.get('created_at'))
                return self.send_json(200,{'ok':True,'id':operation,'database_order_id':result.get('database_order_id'),'total':result['total'],'change_due':result['change_due']})
            if path=='/api/stock':
                result=store.adjust_stock(data.get('product_id'),int(data.get('grams',0)),data.get('mode'),operation,expected_before=int(data['before']) if data.get('mode')=='replace' and data.get('before') is not None else None)
                return self.send_json(200,{'ok':True,**result})
            return self.send_json(404,{'error':'ไม่พบ API'})
        except Exception as exc:return self.send_json(409,{'error':str(exc)})
        finally:
            if store:store.close()

def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--host',default=os.environ.get('PORK_POS_HOST','127.0.0.1'));parser.add_argument('--port',type=int,default=int(os.environ.get('PORT',os.environ.get('PORK_POS_PORT','8765'))));parser.add_argument('--tls-cert');parser.add_argument('--tls-key');args=parser.parse_args()
    if not mobile_token():print('Legacy mobile-token is not configured; account login API remains available.',flush=True)
    if bool(args.tls_cert)!=bool(args.tls_key):raise SystemExit('ต้องระบุ TLS certificate และ key พร้อมกัน')
    if os.environ.get('RENDER')=='true' and not os.environ.get('TIDB_PASSWORD'):raise SystemExit('กำหนด TIDB_PASSWORD ใน Render Environment ก่อนเริ่ม POS API')
    if args.tls_cert:
        context=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER);context.minimum_version=ssl.TLSVersion.TLSv1_2;context.load_cert_chain(args.tls_cert,args.tls_key)
    import os as _os
    from saved_credentials import get_password
    _os.environ['TIDB_PASSWORD']=get_password()
    server=ThreadingHTTPServer((args.host,args.port),Handler);server.daemon_threads=True
    if args.tls_cert:server.socket=context.wrap_socket(server.socket,server_side=True)
    print(f"Pork POS mobile ready on {'https' if args.tls_cert else 'http'}://{args.host}:{args.port}/mobile/",flush=True)
    try:server.serve_forever()
    except KeyboardInterrupt:pass
    finally:server.server_close()
if __name__=='__main__':main()
