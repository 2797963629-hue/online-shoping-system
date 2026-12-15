"""第二轮验收。仅在独立实验库运行，会新增商品、订单和退款。"""
import argparse
import base64
from pathlib import Path
from uuid import uuid4

if __package__:
    from .helpers import Session, parallel
else:
    from helpers import Session, parallel


def verify(port):
    owner = Session(port, 'shop_owner')
    other = Session(port, 'shop_owner')
    buyer = Session(port, 'buyer_lin')
    catalog = '/api/merchant/catalog'
    goods = '/api/merchant/products'
    sample = Path(__file__).resolve().parents[2] / 'src/main/resources/static/assets/images/products/product-pen.jpg'
    picture = 'data:image/jpeg;base64,' + base64.b64encode(sample.read_bytes()).decode()
    data = dict(productName='库存验收-' + uuid4().hex[:10], unitPrice=7,
                categoryId=owner.check(catalog)['categories'][0]['categoryId'])
    assert owner.send(goods, dict(data, imageData='data:image/png;base64,YWJj'))[0] == 400
    owner.check(goods, dict(data, imageData=picture))

    def item():
        return next(p for p in owner.check(catalog)['products'] if p['productName'] == data['productName'])

    original = item()
    pid = original['productId']
    path = goods + '/' + str(pid)
    public = '/products/' + str(pid)
    logs = '/api/merchant/stock-logs?productId=' + str(pid)
    assert original['hasImage'] and buyer.send(public + '/image')[0] == 404
    first = dict(data, unitPrice=11, editVersion=original['editVersion'])
    owner.check(path, first, 'PUT')
    assert other.send(path, dict(first, unitPrice=1, imageData=''), 'PUT')[0] == 409
    assert item()['unitPrice'] == 11 and item()['hasImage']
    owner.check(path + '/visibility', {'active': True}, 'PUT')
    with buyer.client.open(buyer.base + public + '/image', timeout=10) as response:
        assert response.headers.get_content_type() == 'image/jpeg' and response.read(2) == b'\xff\xd8'
    owner.check(path, dict(first, editVersion=item()['editVersion'], imageData=''), 'PUT')
    assert buyer.send(public + '/image')[0] == 404 and not item()['hasImage']
    print('通过：图片校验、上下架可见性、图片移除及旧页面改价冲突')

    stock = path + '/stock'
    change = dict(requestId=str(uuid4()), delta=5, reason='收货入库')
    assert owner.send(stock, {'delta': 1})[0] == 400
    parallel(lambda: owner.check(stock, change), lambda: other.check(stock, change))
    owner.check(stock, change)
    assert item()['stockQty'] == 5 and len(owner.check(logs)) == 1
    assert owner.send(stock, dict(change, reason='其他原因'))[0] == 409
    assert owner.send(stock, dict(change, delta=4))[0] == 409
    for delta in [-6, 2147483647]:
        assert owner.send(stock, dict(requestId=str(uuid4()), delta=delta))[0] == 409
    assert item()['stockQty'] == 5 and len(owner.check(logs)) == 1
    print('通过：并发补货与响应丢失后重试只入账一次，篡改请求与库存越界被拒绝')

    order = dict(**buyer.delivery(), requestId=str(uuid4()), productId=pid, quantity=2, confirmedPrice=11)
    receipt = buyer.check('/api/orders', order)
    assert buyer.check('/api/orders', order) == receipt
    assert item()['stockQty'] == 3
    buyer.pay(receipt['groupId'])
    oid = str(receipt['orderId'])
    buyer.check('/api/me/orders/' + oid + '/refund', {'reason': '库存验收'}, 'PUT')
    for _ in range(2):
        owner.check('/api/merchant/refunds/' + oid, {'decision': 'APPROVED'}, 'PUT')
    owner.check(stock, dict(requestId=str(uuid4()), delta=-1))
    rows = owner.check(logs)[::-1]
    assert [(r['changeType'], r['beforeQty'], r['delta'], r['afterQty']) for r in rows] == [
        ('MANUAL', 0, 5, 5), ('RESERVE', 5, -2, 3), ('REFUND', 3, 2, 5), ('MANUAL', 5, -1, 4)]
    assert rows[0]['requestId'] == change['requestId']
    assert rows[1]['orderId'] == rows[2]['orderId'] == receipt['orderId']
    assert rows[1]['loginName'] == buyer.user and rows[2]['loginName'] == owner.user
    assert owner.check(logs + '&before=' + str(rows[1]['logId'])) == rows[:1]
    assert item()['stockQty'] == 4
    print('通过：商品', pid, '库存 0 → 5 → 3 → 5 → 4，预占与退款各一笔，流水可追溯')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, required=True, help='独立测试实例的应用端口')
    verify(parser.parse_args().port)
