"""第三轮验收。仅在独立实验库运行，会新建店铺、顾客、商品、订单、地址和退款。"""
import argparse
from uuid import uuid4

if __package__:
    from .helpers import ADDRESS, CART, CHECKOUT, GOODS, ORDERS, Session, new_user, parallel, product, store
else:
    from helpers import ADDRESS, CART, CHECKOUT, GOODS, ORDERS, Session, new_user, parallel, product, store


def verify_direct_stock(seller, buyer):
    pid = product(seller, '直购补货', 7.5, 1)
    addr = buyer.delivery()
    purchase = dict(**addr, productId=pid, quantity=1, confirmedPrice=7.5, requestId=str(uuid4()))
    retry = dict(purchase, requestId=str(uuid4()), quantity=2)
    lookup = CHECKOUT + '/' + retry['requestId']
    logs = f'/api/merchant/stock-logs?productId={pid}'

    def conflict(payload, reason):
        status, error = buyer.send('/api/orders', payload)
        assert status == 409 and reason in error.get('detail', ''), (status, error.get('detail'))

    # 还有一件但买两件，不能让缺货掩盖地址或价格错误。
    wrong_price = dict(retry, confirmedPrice=8)
    conflict(dict(wrong_price, revision=addr['revision'] + 1), '收货地址已变更')
    conflict(wrong_price, '售价已调整')
    conflict(retry, '库存不足')
    assert buyer.send(lookup)[0] == 404 and buyer.check(ORDERS) == []
    assert buyer.check(f'/products/{pid}')['stockQty'] == 1 and len(seller.check(logs)) == 1

    receipt = buyer.check('/api/orders', purchase)
    assert receipt['orderAmount'] == 7.5 and buyer.check(f'/products/{pid}')['stockQty'] == 0
    assert buyer.check('/api/orders', purchase) == receipt
    conflict(dict(purchase, quantity=2), '请求号已用于')
    conflict(retry, '库存不足')
    assert buyer.send(lookup)[0] == 404 and len(buyer.check(ORDERS)) == 1
    buyer.pay(receipt['groupId'])

    seller.check(f'{GOODS}/{pid}/stock', dict(requestId=str(uuid4()), delta=2))
    second = buyer.check('/api/orders', retry)
    assert second['orderId'] != receipt['orderId'] and second['orderAmount'] == 15
    assert buyer.check(lookup)['orders'][0]['orderId'] == second['orderId']
    assert len(buyer.check(ORDERS)) == 2 and buyer.check(f'/products/{pid}')['stockQty'] == 0
    assert [(r['changeType'], r['delta']) for r in seller.check(logs)[::-1]] == [
        ('MANUAL', 1), ('RESERVE', -1), ('MANUAL', 2), ('RESERVE', -2)]
    buyer.pay(second['groupId'])
    print('通过：直购按地址、价格、库存顺序校验，售罄后重试不重复成交，缺货回滚后原号补货可成交')


def verify(port):
    a, b = Session(port, 'shop_owner'), store(port)
    verify_direct_stock(a, new_user(port))
    user, outsider = new_user(port), new_user(port)
    addr = user.delivery()
    address_path = ADDRESS + '/' + str(addr['addressId'])
    old = user.check(ADDRESS)[0]
    assert outsider.check(ADDRESS) == []
    assert outsider.send(address_path, old, 'PUT')[0] == 409
    assert outsider.send(address_path + '?revision=1', method='DELETE')[0] == 409

    book = product(a, '笔记本', 12.5, 12)
    pen = product(b, '笔', 3.5, 2)
    bag = product(a, '笔袋', 6, 8)
    for pid, qty in [(book, 1), (book, 1), (pen, 3), (bag, 1)]:
        user.check(CART + '/' + str(pid), dict(quantity=qty))
    before = user.check(CART)
    assert len(before) == 3 and outsider.check(CART) == []
    assert outsider.send(CART + '/' + str(book) + '?quantity=2', method='DELETE')[0] == 409

    def stock(pid):
        return user.check('/products/' + str(pid))['stockQty']

    def line(pid, qty, price):
        return dict(productId=pid, quantity=qty, confirmedPrice=price)

    token = str(uuid4())
    lookup = CHECKOUT + '/' + token
    purchase = dict(**addr, requestId=token, items=[line(pen, 3, 3.5), line(book, 2, 12.5)])
    assert user.send(CHECKOUT, purchase)[0] == 409
    assert user.check(CART) == before and user.check(ORDERS) == []
    assert user.send(lookup)[0] == 404 and (stock(book), stock(pen)) == (12, 2)
    assert user.send(CHECKOUT, dict(purchase, revision=2))[0] == 409
    assert user.send(CHECKOUT, dict(purchase, items=[line(book, 2, 11)]))[0] == 409
    assert user.send(CHECKOUT, dict(purchase, items=[line(book, 1, 12.5)]))[0] == 409
    print('通过：地址和购物车隔离，商品合并、缺货、旧地址、变价和数量冲突均未留下订单')

    b.check(GOODS + '/' + str(pen) + '/stock', dict(requestId=str(uuid4()), delta=8))
    results = parallel(lambda: user.check(CHECKOUT, purchase), lambda: user.check(CHECKOUT, purchase))
    result = results[0]
    assert result == results[1] == user.check(lookup)
    assert len(result['orders']) == 2 and result['totalAmount'] == 35.50
    assert sorted(o['orderAmount'] for o in result['orders']) == [10.50, 25]
    assert (stock(book), stock(pen)) == (10, 7)
    assert [p['productId'] for p in user.check(CART)] == [bag]
    group_path = ORDERS + '?groupId=' + str(result['groupId'])
    assert user.check(group_path) == result['orders'] and outsider.check(group_path) == []
    assert outsider.send(lookup)[0] == 404
    for o in result['orders']:
        assert outsider.check(ORDERS + '?orderId=' + str(o['orderId'])) == []
        path = '/api/merchant/orders?orderId=' + str(o['orderId'])
        assert len(a.check(path)) + len(b.check(path)) == 1
    assert user.send(CHECKOUT, dict(purchase, revision=2))[0] == 409
    assert user.send('/api/orders', dict(**addr, **line(book, 2, 12.5), requestId=token))[0] == 409
    assert user.send(CHECKOUT, dict(purchase, items=[line(book, 2, 12.5)]))[0] == 409
    assert user.check(CHECKOUT, dict(purchase, items=purchase['items'][::-1])) == result
    user.pay(result['groupId'])
    result = user.check(lookup)
    assert all(o['orderStatus'] == 'TO_SHIP' for o in result['orders'])
    print('通过：两店 35.50 元结算拆为 25.00 和 10.50 元，并发重试只成交一次，未勾选商品保留')

    user.check(CART + '/' + str(book), dict(quantity=1))
    second = dict(**addr, requestId=str(uuid4()), items=[line(book, 1, 12.5), line(bag, 1, 6)])
    same = user.check(CHECKOUT, second)
    assert len(same['orders']) == 1 and len(same['orders'][0]['items']) == 2
    assert user.check(CART) == [] and (stock(book), stock(bag)) == (9, 7)
    user.pay(same['groupId'])
    order = str(same['orders'][0]['orderId'])
    user.check(ORDERS + '/' + order + '/refund', dict(reason='多商品退款'), 'PUT')
    refund = [r for r in a.check('/api/merchant/refunds') if str(r['orderId']) == order]
    assert len(refund) == 1 and refund[0]['refundAmount'] == 18.5
    for _ in range(2):
        a.check('/api/merchant/refunds/' + order, dict(decision='APPROVED'), 'PUT')
    assert (stock(book), stock(bag), stock(pen)) == (10, 8, 7)
    print('通过：同店多商品合为一笔，整单退款 18.50 元，重复审核仅逐件回补一次')

    user.check(address_path, dict(old, location='测试路 2 号'), 'PUT')
    assert user.send(address_path, old, 'PUT')[0] == 409
    user.check(address_path + '?revision=2', method='DELETE')
    assert user.check(ADDRESS) == []
    a.check(GOODS + '/' + str(book), dict(productName='更名', categoryId=20, unitPrice=50, editVersion=0), 'PUT')
    a.check(GOODS + '/' + str(book) + '/visibility', dict(active=False), 'PUT')
    assert user.check(CHECKOUT, purchase) == result == user.check(lookup)
    assert all(o['location'] == old['location'] for o in user.check(ORDERS))
    print('通过：删地址、改名、改价、下架后仍可查原成交快照，原请求号不再下单')

    # 两名顾客按相反顺序提交同一批跨店商品，仅一件商品库存为 1。
    last = product(b, '最后一件', 1, 1)
    payloads = []
    for buyer in [user, outsider]:
        for pid in [last, bag]:
            buyer.check(CART + '/' + str(pid), dict(quantity=1))
        lines = [line(last, 1, 1), line(bag, 1, 6)]
        payloads.append(dict(**buyer.delivery(), requestId=str(uuid4()),
                             items=lines if buyer is user else lines[::-1]))
    results = parallel(lambda: user.send(CHECKOUT, payloads[0]), lambda: outsider.send(CHECKOUT, payloads[1]))
    assert sorted(r[0] for r in results) == [200, 409]
    assert (stock(last), stock(bag)) == (0, 7)
    for buyer, payload, (code, response) in zip([user, outsider], payloads, results):
        if code == 200:
            buyer.pay(response['groupId'])
            assert len(response['orders']) == 2 and buyer.check(CART) == []
        else:
            assert len(buyer.check(CART)) == 2 and buyer.send(CHECKOUT + '/' + payload['requestId'])[0] == 404
    print('通过：两名顾客逆序并发跨店结算，抢到最后一件的一方成交，另一方购物车完整')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, required=True)
    verify(parser.parse_args().port)
