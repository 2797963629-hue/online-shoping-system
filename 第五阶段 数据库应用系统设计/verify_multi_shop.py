"""第一轮验收。在独立测试库新增账号、店铺和订单，运行前检查应用端口。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import uuid4

from verify_last_item import Session


def parallel(first, second):
    gate = Barrier(2)

    def submit(action):
        gate.wait(timeout=10)
        return action()

    with ThreadPoolExecutor(2) as pool:
        return list(pool.map(submit, [first, second]))


def verify(port):
    suffix = uuid4().hex[:10]
    admin = Session(port, 'shop_admin')
    owner = Session(port, 'shop_owner')
    seller = Session(port, 'buyer_lin')
    login = 'merchant_' + suffix
    seller.check('/api/accounts', {'loginName': login, 'password': 'ShopLab2026!'})
    customer = Session(port, 'buyer_lin')
    assert seller.send('/api/merchant/catalog')[0] == 403
    assert seller.send('/api/admin/platform')[0] == 403
    assert admin.send('/api/merchant/catalog')[0] == 403

    shop = {'shopName': '文具店' + suffix, 'introduction': '双店验收', 'requestId': str(uuid4())}
    apply_path = '/api/me/shop-applications'
    seller.check(apply_path, shop)
    seller.check(apply_path, shop)
    first = seller.check('/api/me/shop')['application']
    review_path = '/api/admin/applications/'
    admin.check(review_path + str(first['applicationId']),
                {'decision': 'REJECTED', 'rejectionReason': '请完善简介'}, 'PUT')
    assert seller.check('/api/me/shop')['application']['rejectionReason'] == '请完善简介'
    shop.update(requestId=str(uuid4()), introduction='文具与办公用品')
    seller.check(apply_path, shop)
    application = seller.check('/api/me/shop')['application']

    def approve():
        return admin.send(review_path + str(application['applicationId']), {'decision': 'APPROVED'}, 'PUT')[0]

    assert parallel(approve, approve) == [204, 204]
    stores = admin.check('/api/admin/platform')['shops']
    assert sum(s['loginName'] == login for s in stores) == 1
    print('通过：申请、拒绝、重新申请、并发审批与角色授权')

    catalog = '/api/merchant/catalog'
    products = '/api/merchant/products'
    first_store = owner.check(catalog)['shop']['shopId']
    seller.check(products, {'productName': '黑色中性笔', 'unitPrice': 6, 'categoryId': 20, 'shopId': first_store})
    own = seller.check(catalog + '?shopId=' + str(first_store))
    assert len(own['products']) == 1 and own['shop']['shopId'] != first_store
    product_id = own['products'][0]['productId']
    path = products + '/' + str(product_id)
    seller.check(path + '/stock', {'delta': 5, 'requestId': str(uuid4())})
    history = '/api/merchant/stock-logs?productId=' + str(product_id)
    assert owner.check(history) == [] and len(seller.check(history)) == 1
    seller.check(path + '/visibility', {'active': True}, 'PUT')
    assert owner.send(path + '/stock', {'delta': 5, 'requestId': str(uuid4())})[0] == 404
    assert owner.send(path + '/visibility', {'active': False}, 'PUT')[0] == 404
    assert owner.send(path, {'productName': '跨店修改', 'editVersion': 0, 'unitPrice': 1, 'categoryId': 20}, 'PUT')[0] == 404
    assert seller.check('/api/merchant/orders?orderId=5001') == []
    assert seller.send('/api/merchant/refunds/5001', {'decision': 'APPROVED'}, 'PUT')[0] == 404
    print('通过：伪造店铺编号、跨店修改、查单及退款均未越权')

    def purchase(session=customer):
        return {**session.delivery(), 'requestId': str(uuid4()), 'productId': product_id, 'quantity': 2, 'confirmedPrice': 6}

    assert seller.send('/api/orders', purchase(seller))[0] == 409
    original = purchase()
    receipts = parallel(lambda: customer.check('/api/orders', original),
                        lambda: customer.check('/api/orders', original))
    assert receipts[0] == receipts[1]
    customer.pay(receipts[0]['groupId'])
    order = str(receipts[0]['orderId'])
    assert seller.check(catalog)['products'][0]['stockQty'] == 3
    assert len(customer.check('/api/me/orders?orderId=' + order)) == 1
    assert seller.check('/api/me/orders?orderId=' + order) == []
    assert len(seller.check('/api/merchant/orders?orderId=' + order)) == 1
    assert owner.check('/api/merchant/orders?orderId=' + order) == []
    print('通过：禁止自购、重复下单只扣一次、本店与本人订单查询')

    product_path = '/products/' + str(product_id)
    moderation = '/api/admin/products/' + str(product_id) + '/moderation'
    admin.check(moderation, {'blocked': True}, 'PUT')
    seller.check(path + '/visibility', {'active': True}, 'PUT')
    assert customer.send(product_path)[0] == 404
    assert customer.send('/api/orders', purchase())[0] == 409
    admin.check(moderation, {'blocked': False}, 'PUT')
    shop_path = '/api/admin/shops/' + str(own['shop']['shopId'])
    admin.check(shop_path, {'enabled': False}, 'PUT')
    assert customer.send(product_path)[0] == 404
    assert customer.send('/api/orders', purchase())[0] == 409
    customer.check('/api/me/orders/' + order + '/refund', {'reason': '验收退款'}, 'PUT')
    assert all(str(r['orderId']) != order for r in owner.check('/api/merchant/refunds'))
    refund_path = '/api/merchant/refunds/' + order
    assert owner.send(refund_path, {'decision': 'APPROVED'}, 'PUT')[0] == 404
    seller.check(refund_path, {'decision': 'APPROVED'}, 'PUT')
    seller.check(refund_path, {'decision': 'APPROVED'}, 'PUT')
    admin.check(shop_path, {'enabled': True}, 'PUT')
    assert customer.check(product_path)['stockQty'] == 5
    print('通过：监管下架、暂停营业、存量售后和退款库存恢复。订单号', order)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, required=True, help='独立测试实例的应用端口')
    verify(parser.parse_args().port)
