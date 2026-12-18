"""在同一 MySQL 会话检查结构、交易、消息和逐单流水。默认只读。"""
import argparse
from contextlib import closing
from pathlib import Path
import shutil
import subprocess
from time import sleep
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
SQL = ROOT / 'database' / 'verification'


def fail_reservation(command, port):
    """仅用于可丢弃的测试库。触发器 DDL 独立提交，不能放进退款的回滚事务。"""
    from integration.helpers import CART, CHECKOUT, ORDERS, new_user, product, store
    from integration.test_events import Stream

    def execute(sql):
        return subprocess.check_output(command, input='USE shopping_lab;\n' + sql, encoding='utf-8', cwd=ROOT)

    seller, buyer = store(port), new_user(port)
    ids = [int(product(seller, '回滚样例', 1, 3)) for _ in range(2)]
    for pid in ids:
        buyer.check(f'{CART}/{pid}', dict(quantity=1))
    original = buyer.check(CART)
    logs = '/api/merchant/stock-logs'
    prior = seller.check(logs)
    data = dict(**buyer.delivery(), requestId=str(uuid4()),
                items=[dict(productId=pid, quantity=1, confirmedPrice=1) for pid in ids])
    lookup = CHECKOUT + '/' + data['requestId']
    # 确认 HTTP 服务和数据库指向同一批新建的样例，避免误操作其他实例。
    check_instance(command, buyer.user)
    trigger = 'test_reserve_' + uuid4().hex
    with closing(Stream(buyer, 'customer')) as customer, closing(Stream(seller, 'merchant')) as merchant:
        execute(f"""
DELIMITER $$
CREATE TRIGGER {trigger} BEFORE INSERT ON stock_log FOR EACH ROW
BEGIN
    IF NEW.change_type='RESERVE' AND NEW.product_id={ids[-1]} THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='isolated test reservation failure';
    END IF;
END$$
DELIMITER ;
""")
        try:
            assert buyer.send(CHECKOUT, data)[0] == 500
            assert buyer.send(lookup)[0] == 404 and buyer.check(ORDERS) == []
            assert buyer.check(CART) == original and seller.check(logs) == prior
            sleep(.25)
            assert customer.inbox.empty() and merchant.inbox.empty()
        finally:
            execute(f'DROP TRIGGER {trigger};')
        receipt = buyer.check(CHECKOUT, data)
        assert buyer.check(lookup) == receipt and buyer.check(CART) == []
        assert len(receipt['orders']) == 1 and receipt['totalAmount'] == 2
        customer.expect('orders cart')
        merchant.expect('orders products')
    buyer.pay(receipt['groupId'])
    print('预占写入失败，订单、购物车、库存及流水回滚，无通知，解除故障后原请求成功。')


def check_instance(command, login):
    # 仅接受 helpers.new_user 生成的随机测试账号。
    if not (login.startswith('test_') and len(login) == 17 and login[5:].isalnum()):
        raise SystemExit('需要独立测试账号')
    query = f"SELECT COUNT(*) FROM shopping_lab.user_account WHERE login_name='{login}';"
    count = subprocess.check_output(command, input=query, encoding='utf-8', cwd=ROOT)
    if not count.strip().endswith('\n1'):
        raise SystemExit('HTTP 服务与核验库不一致')


def make_refund(command, port):
    from integration.helpers import ORDERS, new_user, product, store
    shop, customer = store(port), new_user(port)
    check_instance(command, customer.user)
    pid = product(shop, '退款核验', 1, 2)
    receipt = customer.check('/api/orders', dict(**customer.delivery(), productId=pid, quantity=2,
                                                confirmedPrice=1, requestId=str(uuid4())))
    customer.pay(receipt['groupId'])
    oid = int(receipt['orderId'])
    customer.check(f'{ORDERS}/{oid}/refund', dict(reason='隔离环境核验'), 'PUT')
    shop.check(f'/api/merchant/refunds/{oid}', dict(decision='APPROVED'), 'PUT')
    return oid, int(pid)


def check_section(name, section, fault=None, legacy=False):
    lines = section.strip().splitlines()
    expected = {'required_tables': [23, 3, 3], 'stock_mismatches': [0] * 10, 'invalid_conversations': [0] * 4}
    if not legacy:
        expected['product_detail_columns'] = [2]
    for key, values in expected.items():
        matches = [line for line in lines if line.split('\t')[0] == key]
        if len(matches) != 1:
            raise SystemExit(f'{name} 缺少或重复结构核验 {key}')
        header, = matches
        headers = header.split('\t')
        row = list(map(int, lines[lines.index(header) + 1].split('\t')))
        if fault and not legacy and key == 'stock_mismatches':
            values[headers.index('invalid_restock')] = 1
        if row != values:
            raise SystemExit(f'{name} 校验失败 {dict(zip(headers, row))}')
    print(name, '结构 23/3/3，14 项计数符合预期，invalid_restock =',
          int(bool(fault) and not legacy))
    if legacy:
        return
    rows = lines[lines.index('detail_start') + 1:]
    if not fault:
        if rows:
            raise SystemExit(f'{name} 逐单流水异常\n' + '\n'.join(rows[:6]))
        print(name, '逐单异常 0')
        return
    if len(rows) != 2:
        raise SystemExit(f'预期恰好一条异常，实际输出 {rows[:6]}')
    info = dict(zip(rows[0].split('\t'), rows[1].split('\t')))
    if not (int(info['order_id']) == fault[0] and int(info['product_id']) == fault[1]
            and int(info['shop_id']) > 0 and info['refund_type'] == 'DIRECT'
            and info['refund_delta'] == '2' and info['actual_refund'] == 'NULL'
            and info['anomaly_count'] == '1'):
        raise SystemExit(f'未准确发现故障 {info}')
    print('店铺', info['shop_id'], '订单', info['order_id'], '商品', info['product_id'],
          '应回补 2，实际无回补流水，逐单异常 1')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--compose', action='store_true')
    source.add_argument('--client-config', type=Path)
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--fault-test', type=int, metavar='APP_PORT', help='建测试订单并在回滚事务内注入故障')
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--compare-old', action='store_true', help='同时核对 git 基线 161bee5 的漏检')
    parser.add_argument('--fail-reservation', action='store_true', help='在一次性测试库创建并移除故障触发器')
    args = parser.parse_args()
    if args.fault_test is not None and not (args.isolated_test_db and 0 < args.fault_test < 65536):
        parser.error('故障测试需要指定独立测试实例及 --isolated-test-db')
    if args.compare_old and not args.fault_test:
        parser.error('--compare-old 需要 --fault-test')
    if args.fail_reservation and (not args.fault_test or not __debug__):
        parser.error('--fail-reservation 需要 --fault-test 且不能使用 Python -O')
    if args.compose:
        command = ['docker', 'compose', 'exec', '-T', 'db', 'sh', '-ec',
                   'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot --batch --raw --default-character-set=utf8mb4']
    else:
        if not args.mysql or not args.client_config.is_file():
            parser.error('需要 MySQL 客户端及其配置文件')
        command = [args.mysql, '--defaults-file=' + str(args.client_config.resolve()), '--no-login-paths',
                   '--protocol=TCP', '--host=127.0.0.1', '--batch', '--raw', '--default-character-set=utf8mb4']
    checks = ((SQL / 'verify_current_schema.sql').read_text('utf-8') + "\nSELECT 'detail_start' AS marker;\n"
              + (SQL / 'verify_order_stock.sql').read_text('utf-8'))
    sql = 'START TRANSACTION READ ONLY;\n' + checks + '\nCOMMIT;\n'
    stages = [('正常', None, False)]
    if args.fault_test:
        if args.fail_reservation:
            fail_reservation(command, args.fault_test)
        old = ''
        if args.compare_old:
            old = subprocess.check_output(['git', 'show', '161bee5:database/verification/verify_current_schema.sql'],
                                          cwd=ROOT, encoding='utf-8')
        oid, pid = make_refund(command, args.fault_test)
        # 只改刚生成的订单，在同一连接回滚。异常退出时 MySQL 也会回滚未提交事务。
        sql += f"""
        START TRANSACTION;
        UPDATE product SET stock_qty=stock_qty-2 WHERE product_id={pid} AND stock_qty=2;
        DELETE FROM stock_log WHERE order_id={oid} AND product_id={pid} AND change_type='REFUND' AND delta=2;
        SELECT 'stage_boundary' AS marker;
        """
        if old:
            sql += old + "\nSELECT 'stage_boundary' AS marker;\n"
            stages.append(('故障（旧脚本）', (oid, pid), True))
        sql += checks + "\nROLLBACK;\nSELECT 'stage_boundary' AS marker;\nSTART TRANSACTION READ ONLY;\n" + checks + '\nCOMMIT;\n'
        stages.extend([('故障（新脚本）', (oid, pid), False), ('回滚', None, False)])
    output = subprocess.check_output(command, input=sql, encoding='utf-8', cwd=ROOT)
    sections = output.split('marker\nstage_boundary\n')
    if len(sections) != len(stages):
        raise SystemExit('数据库返回的核验阶段不完整')
    for (name, fault, legacy), section in zip(stages, sections):
        check_section(name, section, fault, legacy)


if __name__ == '__main__':
    main()
