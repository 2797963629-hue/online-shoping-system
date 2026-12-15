"""第四轮验收。仅在独立的实验实例运行，会新增顾客、店铺、商品、订单和物流记录。"""
import argparse
from time import sleep, time
from uuid import uuid4

if __package__:
    from .helpers import CART, CHECKOUT, ORDERS, Session, new_user, parallel, product, store
else:
    from helpers import CART, CHECKOUT, ORDERS, Session, new_user, parallel, product, store


def verify(port, wait_expiry):
    a, b = Session(port, 'shop_owner'), store(port)
    buyer, other = new_user(port), new_user(port)
    address = buyer.delivery()
    book = product(a, '甲店笔记本', 12.5, 40)
    pen = product(b, '乙店中性笔', 3.5, 40)

    def stock():
        return tuple(buyer.check('/products/' + str(pid))['stockQty'] for pid in (book, pen))

    def submit():
        for pid, count in [(book, 2), (pen, 3)]:
            buyer.check(CART + '/' + str(pid), dict(quantity=count))
        payload = dict(**address, requestId=str(uuid4()), items=[
            dict(productId=book, quantity=2, confirmedPrice=12.5),
            dict(productId=pen, quantity=3, confirmedPrice=3.5)])
        result = buyer.check(CHECKOUT, payload)
        assert result['totalAmount'] == 35.5
        orders = result['orders']
        assert len(orders) == 2 and all(o['orderStatus'] == 'UNPAID' for o in orders)
        assert all(885 < o['deadlineMs']/1000 - time() <= 905 for o in orders)
        return payload, '/api/me/groups/' + str(result['groupId']), {
            o['items'][0]['productId']: str(o['orderId']) for o in orders}

    def put(session, path, body=None):
        return session.send(path, body or {}, 'PUT')[0]

    def events(oid):
        return [e['toStatus'] for e in buyer.check(ORDERS + '/' + oid + '/events')]

    payload, path, ids = submit()
    assert stock() == (38, 37)
    assert put(other, path + '/pay') == put(other, path + '/cancel') == 404
    assert put(buyer, ORDERS + '/' + ids[book] + '/refund', {'reason': '未付款'}) == 409
    assert parallel(lambda: put(buyer,path+'/cancel'), lambda: put(buyer,path+'/cancel')) == [204, 204]
    assert put(buyer, path+'/pay') == 409 and stock() == (40, 40)
    assert all(o['orderStatus'] == 'CANCELLED' for o in buyer.check(CHECKOUT, payload)['orders'])
    for pid, shop in [(book, a), (pen, b)]:
        rows = shop.check('/api/merchant/stock-logs?productId=' + str(pid))
        assert [r['changeType'] for r in rows if str(r['orderId']) == ids[pid]] == ['RELEASE', 'RESERVE']
        assert events(ids[pid]) == ['UNPAID', 'CANCELLED']
    print('通过：整组取消和并发重试只释放一次，旧请求不会重新开单，跨账号操作被拒绝')

    payload, path, ids = submit()
    ship_a = '/api/merchant/orders/' + ids[book] + '/ship'
    ship_b = '/api/merchant/orders/' + ids[pen] + '/ship'
    receive = ORDERS + '/' + ids[book] + '/receive'
    tracking = dict(trackingNo='SHOP-A-123')
    store_order = '/api/merchant/orders?orderId=' + ids[book]
    assert a.check(store_order)[0]['location'] is None
    assert put(a, ship_a, tracking) == 409
    assert put(buyer, receive) == 409
    assert parallel(lambda: put(buyer,path+'/pay'), lambda: put(buyer,path+'/pay')) == [204, 204]
    assert put(buyer, path+'/cancel') == 409 and stock() == (38, 37)
    assert a.check(store_order)[0]['location'] is not None
    assert put(a, ship_b, tracking) == 404
    assert put(a, ship_a, dict(trackingNo=' ')) == 400
    assert put(a, ship_a, tracking) == put(a, ship_a, tracking) == 204
    assert put(a, ship_a, dict(trackingNo='DIFFERENT')) == 409
    orders = buyer.check(CHECKOUT, payload)['orders']
    assert {str(o['orderId']):o['orderStatus'] for o in orders} == {ids[book]:'SHIPPED', ids[pen]:'TO_SHIP'}
    assert put(buyer, ORDERS + '/' + ids[book] + '/refund', dict(reason='已发货')) == 409
    assert put(other,receive) == 404
    assert put(buyer,receive) == put(buyer,receive) == 204
    assert events(ids[book]) == ['UNPAID','TO_SHIP','SHIPPED','COMPLETED']
    assert events(ids[pen]) == ['UNPAID','TO_SHIP']
    assert other.send(ORDERS + '/' + ids[book] + '/events')[0] == 404
    assert b.send(ship_a.replace('/ship','/events'))[0] == 404
    assert len(a.check(ship_a.replace('/ship','/events'))) == 4
    print('通过：模拟付款不二次扣库存，甲店可单独发货和收货，乙店仍待发货，物流单号和历史受保护')

    refund = ORDERS + '/' + ids[pen] + '/refund'
    review = '/api/merchant/refunds/' + ids[pen]
    assert put(buyer, refund, dict(reason='取消乙店商品')) == 204
    assert put(b, ship_b, tracking) == 409
    assert put(b, review, dict(decision='APPROVED')) == 204
    assert put(b, ship_b, tracking) == 409
    assert events(ids[pen]) == ['UNPAID','TO_SHIP','REFUNDED']
    assert stock() == (38, 40)
    print('通过：待审退款暂停发货，退款只回补乙店，已经发货的订单禁止直接入库')

    for _ in range(3):
        before = stock()
        payload, path, ids = submit()
        codes = parallel(lambda: put(buyer,path+'/pay'), lambda: put(buyer,path+'/cancel'))
        assert sorted(codes) == [204,409]
        paid = codes[0] == 204
        assert stock() == ((before[0]-2,before[1]-3) if paid else before)
        for oid in ids.values():
            assert events(oid) == ['UNPAID', 'TO_SHIP' if paid else 'CANCELLED']
    print('通过：付款与取消并发竞争三轮，每组仅一方成功且两家店的状态一致')


    if wait_expiry:
        before = stock()
        payload, path, ids = submit()
        lookup = CHECKOUT + '/' + payload['requestId']
        deadline = buyer.check(lookup)['orders'][0]['deadlineMs']/1000
        print('等待实际 15 分钟期限，结算组', path.split('/')[-1], flush=True)
        sleep(max(0, deadline-time()+0.2))
        for _ in range(30):
            if all(o['orderStatus'] == 'EXPIRED' for o in buyer.check(lookup)['orders']):
                break
            sleep(1)
        else:
            raise AssertionError('超时任务未及时关闭订单')
        assert put(buyer,path+'/pay') == put(buyer,path+'/cancel') == 409
        sleep(6)
        assert before == stock()
        for oid in ids.values():
            assert events(oid) == ['UNPAID','EXPIRED']
        print('通过：自然超时后整组释放一次库存，付款和取消都不能改变最终状态')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--wait-expiry', action='store_true', help='另等约 15 分钟验证定时任务')
    args = parser.parse_args()
    verify(args.port, args.wait_expiry)
