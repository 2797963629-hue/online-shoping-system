"""第四轮补充。仅连接独立实验库，创建测试店铺，核验监管记录及店铺隔离。"""
import argparse
from urllib.parse import urlencode
from uuid import uuid4

if __package__:
    from .helpers import GOODS, Session, parallel, product, store
else:
    from helpers import GOODS, Session, parallel, product, store


def verify(port):
    admin = Session(port, 'shop_admin')
    other = Session(port, 'shop_owner')
    seller = store(port)
    buyer = Session(port, 'buyer_lin')
    catalog = '/api/merchant/catalog'
    shop_id = seller.check(catalog)['shop']['shopId']
    shop_path = f'/api/admin/shops/{shop_id}'
    products = '/api/admin/products'
    logs = '/api/admin/logs'
    name = '监管_验收%' + uuid4().hex[:6]
    pid = product(seller, name, 12.5, 3)
    sold = product(seller, name, 5, 1)
    hidden = product(seller, name, 6, 2)
    seller.check(f'{GOODS}/{hidden}/visibility', {'active': False}, 'PUT')
    seller.check(f'{GOODS}/{sold}/stock', {'delta': -1, 'requestId': str(uuid4())})
    block_path = f'{products}/{pid}/moderation'

    def search(**params):
        return admin.check(products + '?' + urlencode({'shopId': shop_id, **params}))

    def get_shop():
        data = admin.check('/api/admin/platform')
        assert 'products' not in data
        return next(s for s in data['shops'] if s['shopId'] == shop_id)

    for user in (buyer, other, seller):
        for path in (products, logs, f'{products}/{pid}/image'):
            assert user.send(path)[0] == 403
        assert user.send(block_path, {'blocked': True, 'reason': '越权'}, 'PUT')[0] == 403
        assert user.send(shop_path, {'enabled': False, 'reason': '越权'}, 'PUT')[0] == 403
    for query in ('page=0', 'pageSize=101', 'status=OTHER', 'shopId=-1'):
        assert admin.send(products + '?' + query)[0] == 400
    assert admin.send(logs + '?pageSize=-1')[0] == 400
    assert search(keyword=name, categoryId=20, page=2, pageSize=1)['items'][0]['productId'] == sold
    assert search(keyword=pid)['total'] == 1 and search(categoryId=10)['total'] == 0
    assert search(shopId=other.check(catalog)['shop']['shopId'], keyword=name)['total'] == 0
    assert [x['status'] for x in search()['items']] == ['ON_SALE', 'SOLD_OUT', 'INACTIVE']
    assert get_shop()['productCount'] == 3 and get_shop()['visibleCount'] == 2
    print('通过：管理员权限、组合搜索、编号、分页边界和平台可见性')

    for reason in (None, '  ', 'a' * 201):
        assert admin.send(block_path, {'blocked': True, 'reason': reason}, 'PUT')[0] == 400
        assert admin.send(shop_path, {'enabled': False, 'reason': reason}, 'PUT')[0] == 400
    assert get_shop()['lastLogId'] == 0
    assert search(keyword=pid)['items'][0]['lastLogId'] == 0
    block = {'blocked': True, 'reason': '商品描述需补充', 'expectedLogId': 0}

    def submit():
        return admin.send(block_path, block, 'PUT')[0]

    assert parallel(submit, submit) == [204, 204]
    entry = admin.check(logs + '?action=PRODUCT_BLOCK&pageSize=1')['items'][0]
    assert entry['loginName'] == 'shop_admin' and entry['productId'] == pid
    assert entry['reason'] == block['reason'] and entry['shopId'] == shop_id
    assert sum(x['productId'] == pid for x in admin.check(logs)['items']) == 1
    assert search(status='BLOCKED')['items'][0]['lastLogId'] == entry['logId']
    assert seller.check(catalog)['products'][0]['blockReason'] == block['reason']
    assert all(x['productId'] != pid for x in other.check(catalog)['products'])
    assert buyer.send(f'/products/{pid}')[0] == 404
    print('通过：原因校验、并发下架只记一次、商家查看本店原因')

    note = '营业资料待核实'
    admin.check(shop_path, {'enabled': False, 'reason': note, 'expectedLogId': 0}, 'PUT')
    assert get_shop()['visibleCount'] == 0 and get_shop()['pauseReason'] == note
    assert seller.check(catalog)['pauseReason'] == note and not other.check(catalog)['pauseReason']
    assert search(status='SHOP_PAUSED')['total'] == 2
    assert search(status='BLOCKED')['total'] == 1
    admin.check(shop_path, {'enabled': True}, 'PUT')
    assert buyer.send(f'/products/{pid}')[0] == 404
    assert buyer.send(f'/products/{hidden}')[0] == 404
    assert admin.send(shop_path, {'enabled': False, 'reason': note, 'expectedLogId': 0}, 'PUT')[0] == 409
    admin.check(block_path, {'blocked': False, 'expectedLogId': entry['logId']}, 'PUT')
    assert admin.send(block_path, block, 'PUT')[0] == 409
    assert buyer.check(f'/products/{pid}')['stockQty'] == 3
    assert seller.check(catalog)['products'][0]['blockReason'] is None
    assert seller.check(catalog)['pauseReason'] is None
    assert [x['status'] for x in search()['items']] == ['ON_SALE', 'SOLD_OUT', 'INACTIVE']
    print('通过：恢复营业保留原限制和上下架状态，旧页面不能覆盖新决定')

    category = '新分类' + uuid4().hex[:8]
    admin.check('/api/admin/categories', {'name': category})
    row = admin.check(logs + '?action=CATEGORY_CREATE')['items'][0]
    assert row['targetName'] == category and row['categoryId'] is not None
    assert admin.send('/api/admin/categories', {'name': category})[0] == 409
    assert admin.check(logs)['items'][0]['logId'] == row['logId']
    assert admin.check(logs + '?action=APPLICATION_APPROVE')['items'][0]['applicationId']
    print('通过：入驻和分类操作留痕，重名失败未产生新日志')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, required=True)
    verify(parser.parse_args().port)
