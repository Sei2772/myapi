"""Existing mydb schema only. Cloud DDL and seeding are intentionally absent."""
import json,sqlite3,uuid
import threading,time,logging
from pathlib import Path
from decimal import Decimal,ROUND_HALF_UP
from datetime import datetime
from contextlib import contextmanager
from db_connection import connect
from core import validate_payment,total,line_total

def rounded(v):return int(Decimal(str(v)).quantize(Decimal('1'),rounding=ROUND_HALF_UP))

class TiDBStore:
    def __init__(self,config,journal_path,connection_factory=None):
        self.config=config;self.factory=connection_factory or (lambda:connect(config));self.data=Path(journal_path).parent
        self._products=None;self._products_at=0;self._refreshing=False;self._generation=0
        self._cache_lock=threading.Lock()
        Path(journal_path).parent.mkdir(parents=True,exist_ok=True)
        self.journal=sqlite3.connect(str(journal_path))
        self.journal.execute('CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY,status TEXT,payload TEXT)');self.journal.commit()
    def units(self):
        m=self.config.get('mapping',{})
        if m.get('price_unit') not in ('baht_per_gram','baht_per_kg') or m.get('quantity_unit') not in ('gram','kg'):
            raise ValueError('ยืนยันหน่วย Price_gram และ quantity ใน database.mapping ก่อนอ่านราคา/สต็อก')
        return m
    def to_grams(self,v):return rounded(Decimal(str(v))*(1000 if self.units()['quantity_unit']=='kg' else 1))
    def from_grams(self,v):return Decimal(v)/(1000 if self.units()['quantity_unit']=='kg' else 1)
    def to_price(self,v):return rounded(Decimal(str(v))*(100000 if self.units()['price_unit']=='baht_per_gram' else 100))
    def from_price(self,v):return Decimal(v)/(100000 if self.units()['price_unit']=='baht_per_gram' else 100)
    @contextmanager
    def connection(self):
        db=self.factory()
        try:yield db
        except Exception:
            try:db.rollback()
            except Exception:pass
            raise
        finally:db.close()
    def read(self,sql,args=()):
        with self.connection() as db:
            with db.cursor() as c:c.execute(sql,args);return c.fetchall()
    def products(self):
        # Only the first load blocks. Repainting/searching must not query TiDB.
        if self._products is None:
            self._products=self._read_products();self._products_at=time.monotonic()
        with self._cache_lock:
            if time.monotonic()-self._products_at>30 and not self._refreshing:
                self._refreshing=True
                threading.Thread(target=self._refresh_products,args=(self._generation,),daemon=True).start()
            return [dict(row) for row in self._products]
    def _refresh_products(self,generation):
        try:
            rows=self._read_products()
            with self._cache_lock:
                if generation==self._generation:self._products=rows;self._products_at=time.monotonic()
        except Exception:
            logging.warning('Product refresh failed; retaining last loaded catalog')
            with self._cache_lock:self._products_at=time.monotonic()
        finally:
            with self._cache_lock:self._refreshing=False
    def _read_products(self):
        self.units()
        rows=self.read('''SELECT p.idProduct,p.ProductName,p.Price_gram,p.quantity,p.img,
            p.ProductType_idProductType,t.ProductType_Name FROM product p
            LEFT JOIN producttype t ON t.idProductType=p.ProductType_idProductType
            WHERE p.isDeleted=0 ORDER BY p.idProduct''')
        return [{'id':r['idProduct'],'name':r['ProductName'],'price':self.to_price(r['Price_gram']),
            'stock':self.to_grams(r['quantity']),'img':r['img'],'type_id':r['ProductType_idProductType'],
            'type_name':r['ProductType_Name']} for r in rows]
    def refresh_products(self):
        with self._cache_lock:self._generation+=1;generation=self._generation
        rows=self._read_products()
        with self._cache_lock:
            if generation==self._generation:self._products=rows;self._products_at=time.monotonic()
        return rows
    def product_types(self):
        from product_categories import CATEGORIES
        ids=tuple(key for key,_ in CATEGORIES)
        rows=self.read('SELECT idProductType,ProductType_Name FROM producttype WHERE idProductType IN (%s,%s,%s,%s,%s,%s)',ids)
        by_id={row['idProductType']:row for row in rows}
        return [dict(by_id[key]) for key in ids if key in by_id]
    def users(self):return self.read('SELECT user_id,user_name,role FROM users ORDER BY user_id')
    def shops(self):return self.read('SELECT idMeatShop,nameMeatShop FROM meatshop ORDER BY idMeatShop')
    def orders(self):
        return self.read('''SELECT o.id,o.created_at,o.user_id,d.id AS detail_id,d.product_name,
            d.product_weight,d.idProduct,d.product_price FROM orders o JOIN orderdetail d ON d.order_id=o.id
            WHERE d.isDelete=0 ORDER BY o.created_at DESC,o.id DESC LIMIT 100''')
    def mark(self,key,status,payload):
        with self.journal:self.journal.execute('INSERT OR REPLACE INTO operations VALUES(?,?,?)',(key,status,json.dumps(payload,ensure_ascii=False)))
    def write(self,key,op):
        self.units()
        if not self.config.get('mapping',{}).get('confirmed'):raise ValueError('ยังไม่ได้ยืนยัน mapping จึงยังไม่เขียนฐานข้อมูล')
        unresolved=self.journal.execute("SELECT id FROM operations WHERE status IN ('pending','uncertain') LIMIT 1").fetchone()
        if unresolved:raise RuntimeError('รายการยังไม่ทราบผล '+unresolved[0]+' ตรวจฐานข้อมูลก่อนทำรายการใหม่')
        self.mark(key,'pending',{});committing=False;payload={}
        try:
            with self.connection() as db:
                db.begin()
                with db.cursor() as c:payload=op(c)
                self.mark(key,'pending',payload);committing=True;db.commit()
            self.mark(key,'done',payload)
            with self._cache_lock:
                self._generation+=1;self._products=None
            return payload
        except Exception:
            self.mark(key,'uncertain' if committing else 'failed',payload);raise
    def price(self,pid,value):
        if not isinstance(value,int) or value<=0:raise ValueError('ราคาต้องมากกว่า 0')
        def op(c):
            c.execute('UPDATE product SET Price_gram=%s WHERE idProduct=%s AND isDeleted=0',(self.from_price(value),pid))
            return {'kind':'price','product_id':pid,'price':value}
        return self.write('price:'+uuid.uuid4().hex,op)
    def receive(self,pid,g,analysis=None):
        if not isinstance(g,int) or g<=0:raise ValueError('น้ำหนักต้องมากกว่า 0')
        def op(c):
            c.execute('UPDATE product SET quantity=quantity+%s WHERE idProduct=%s AND isDeleted=0',(self.from_grams(g),pid))
            if c.rowcount!=1:raise ValueError('ไม่พบสินค้า หรือถูกลบแล้ว')
            return {'kind':'receive','product_id':pid,'grams':g,'analysis':analysis}
        return self.write('receive:'+uuid.uuid4().hex,op)
    def adjust_stock(self,pid,g,mode,operation_id,evidence=None,expected_before=None):
        if mode not in ('replace','add') or not isinstance(g,int) or g<=0:raise ValueError('น้ำหนักต้องมากกว่า 0')
        old=self.journal.execute('SELECT status,payload FROM operations WHERE id=?',(operation_id,)).fetchone()
        if old:
            if old[0]=='done':return json.loads(old[1])
            raise RuntimeError('รายการนี้เคยส่งแล้ว กรุณาตรวจสอบผลก่อนทำรายการใหม่')
        photo=None
        if evidence:
            if not self.config.get('stock_extras'):raise ValueError('ยังไม่ได้เปิดเก็บรูปสต็อกในฐานข้อมูล')
            from sale_media import load_sale_photo
            photo=load_sale_photo(evidence,self.data/'stock-photos')
        def op(c):
            c.execute('SELECT quantity FROM product WHERE idProduct=%s AND isDeleted=0 FOR UPDATE',(pid,))
            row=c.fetchone()
            if not row:raise ValueError('ไม่พบสินค้า')
            before=self.to_grams(row['quantity']);after=g if mode=='replace' else before+g
            if mode=='replace' and expected_before is not None and before!=expected_before:
                raise ValueError(f'สต็อกสินค้า {pid} เปลี่ยนระหว่างออฟไลน์: ฐานข้อมูล {before/1000:.3f} กก. / ยอดที่เครื่องเคยเห็น {expected_before/1000:.3f} กก. กรุณาตรวจยอดก่อนซิงก์ต่อ')
            c.execute('UPDATE product SET quantity=%s WHERE idProduct=%s AND isDeleted=0',(self.from_grams(after),pid))
            if self.config.get('stock_extras'):
                c.execute('INSERT INTO stock_adjustments(operation_id,product_id,mode,weight_kg,before_kg,after_kg,photo,photo_captured_at,created_at) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s)',
                    (operation_id,str(pid),mode,Decimal(g)/1000,Decimal(before)/1000,Decimal(after)/1000,photo,(evidence or {}).get('photo_captured_at'),datetime.utcnow().isoformat()))
            return {'kind':'stock_'+mode,'product_id':pid,'grams':g,'before':before,'after':after,'photo_saved':photo is not None}
        return self.write(operation_id,op)
    def checkout(self,sale_id,cart,method,received=None,order='',verified=False,created_at=None):
        old=self.journal.execute('SELECT status,payload FROM operations WHERE id=?',(sale_id,)).fetchone()
        if old and old[0]=='done':return json.loads(old[1])
        m=self.units()
        if m.get('order_weight_unit') not in ('gram','kg') or m.get('order_price_kind') not in ('line_total_baht','baht_per_gram','baht_per_kg') or m.get('user_id') is None:
            raise ValueError('ยืนยันหน่วย product_weight, ความหมาย product_price และ user_id ก่อนขาย')
        change=validate_payment(cart,method,received,order,verified);requested={}
        photos=[]
        if self.config.get('sale_extras'):
            from sale_media import load_sale_photo
            photos=[load_sale_photo(item,self.data/'sale-photos') for item in cart]
        for i in cart:
            if not isinstance(i['grams'],int) or i['grams']<=0 or not isinstance(i['price'],int) or i['price']<=0:raise ValueError('รายการไม่ถูกต้อง')
            requested[i['id']]=requested.get(i['id'],0)+i['grams']
        created=datetime.fromisoformat(created_at) if created_at else datetime.now().astimezone()
        record={'id':sale_id,'created':created.isoformat(),'method':method,'received':received,
            'change_due':change,'grab_order':order.strip(),'total':total(cart),'items':cart,'user_id':m['user_id'],'rounding':'whole_baht_half_up'}
        def op(c):
            c.execute("SELECT TABLE_NAME,EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('orders','orderdetail') AND COLUMN_NAME='id'")
            ids={r['TABLE_NAME']:r['EXTRA'] for r in c.fetchall()}
            if any('auto_increment' not in ids.get(t,'').lower() for t in ('orders','orderdetail')):
                raise ValueError('orders.id / orderdetail.id ไม่ใช่ AUTO_INCREMENT ต้องปรับ mapping ให้ตรงชนิด id ก่อนขาย')
            c.execute('SELECT user_id FROM users WHERE user_id=%s',(m['user_id'],))
            if not c.fetchone():raise ValueError('ไม่พบ user_id ของผู้ขาย')
            for pid,g in sorted(requested.items()):
                c.execute('SELECT quantity FROM product WHERE idProduct=%s AND isDeleted=0 FOR UPDATE',(pid,));r=c.fetchone()
                if not r or self.to_grams(r['quantity'])<g:raise ValueError('สต็อกไม่พอหรือสินค้าถูกลบแล้ว')
            c.execute('INSERT INTO orders(created_at,user_id) VALUES(%s,%s)',(created.strftime('%Y-%m-%d %H:%M:%S'),m['user_id']))
            order_id=c.lastrowid;record['database_order_id']=order_id
            if not order_id:raise ValueError('ไม่ได้รับ orders.id จากฐานข้อมูล')
            if self.config.get('sale_extras') or self.config.get('payment_details'):
                c.execute('UPDATE orders SET payment_method=%s,received_amount=%s,change_amount=%s,grab_order=%s WHERE id=%s',
                    (method,Decimal(received)/100 if received is not None else None,Decimal(change)/100,order.strip(),order_id))
            for index,i in enumerate(cart):
                weight=Decimal(i['grams'])/(1000 if m['order_weight_unit']=='kg' else 1)
                price=Decimal(line_total(i['grams'],i['price']))/100 if m['order_price_kind']=='line_total_baht' else Decimal(i['price'])/(100000 if m['order_price_kind']=='baht_per_gram' else 100)
                c.execute('INSERT INTO orderdetail(order_id,product_name,product_weight,idProduct,product_price,isDelete) VALUES(%s,%s,%s,%s,%s,0)',(order_id,i['name'],weight,i['id'],price))
                if self.config.get('sale_extras'):
                    detail_id=c.lastrowid
                    c.execute('UPDATE orderdetail SET sale_photo=%s,photo_captured_at=%s,sale_meta_json=%s WHERE id=%s',
                        (photos[index],i.get('photo_captured_at'),json.dumps({'analysis':i.get('analysis'),'classification':i.get('classification'),'sensors':i.get('sensors'),'temperature_pricing':i.get('temperature_pricing')},ensure_ascii=False),detail_id))
            for pid,g in sorted(requested.items()):
                amount=self.from_grams(g);c.execute('UPDATE product SET quantity=quantity-%s WHERE idProduct=%s AND isDeleted=0 AND quantity>=%s',(amount,pid,amount))
                if c.rowcount!=1:raise ValueError('สต็อกไม่พอ')
            return record
        return self.write(sale_id,op)
    def recent(self):
        # Complete receipt/payment details exist only locally in this schema.
        values=[json.loads(r[0]) for r in self.journal.execute("SELECT payload FROM operations WHERE status='done' ORDER BY rowid DESC")]
        return [r for r in values if 'method' in r][:30]
    def close(self):self.journal.close()

def open_store(config,path,demo=False):
    from core import Store
    if demo or config.get('driver','sqlite')=='sqlite':return Store(path,demo)
    if config.get('driver')!='tidb':raise ValueError('database.driver ต้องเป็น sqlite หรือ tidb')
    if config.get('offline_enabled'):
        from offline_store import OfflineStore
        return OfflineStore(config,Path(path).parent)
    return TiDBStore(config,Path(path).with_name('cloud-journal.sqlite3'))
