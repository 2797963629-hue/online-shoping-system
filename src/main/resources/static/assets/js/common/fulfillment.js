// 顾客和商家共用订单状态、物流信息与操作历史。
const orderFlow = (() => {
    const labels = {
        UNPAID:'待付款', TO_SHIP:'待发货', SHIPPED:'待收货', COMPLETED:'已完成',
        EXPIRED:'超时关闭', CANCELLED:'已取消', REFUNDED:'已退款', LEGACY:'历史成交'
    };

    function node(tag, text, className) {
        const el = document.createElement(tag);
        if (text) el.textContent = text;
        if (className) el.className = className;
        return el;
    }

    function stamp(value) {
        return value.replace('T', ' ').slice(0,19);
    }

    // 按钮禁用只用于提示。操作是否允许由服务端持锁复核。
    async function update(panel, path, data, refresh) {
        if (panel.dataset.busy) return;
        panel.dataset.busy = '1';
        const feedback = panel.querySelector('.flow-feedback');
        const controls = panel.querySelectorAll('button,input');
        controls.forEach(b => b.disabled = true);
        feedback.textContent = '正在处理…';
        try {
            const response = await Gogo.userRequest('/api/' + path, {
                method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)
            });
            if (!response) return;
            if (response.ok) {
                await refresh();
                return;
            }
            const problem = await response.json().catch(() => ({}));
            feedback.textContent = problem.detail || '操作未完成，请核对登录状态。';
        } catch {
            feedback.textContent = '没有收到结果，请先刷新订单核对。';
        } finally {
            delete panel.dataset.busy;
            controls.forEach(b => b.disabled = false);
        }
        const retry = node('button','刷新订单','flow-link');
        retry.onclick = refresh;
        feedback.append('　',retry);
    }

    function payment(orders, refresh, clockOffset, onDeadline) {
        const first = orders[0];
        const box = node('section',null,'payment-panel');
        const info = node('div');
        const cents = orders.flatMap(o => o.items).reduce((sum,line) =>
            sum + BigInt(Math.round(line.salePrice * 100)) * BigInt(line.quantity), 0n);
        const amount = '¥' + (cents / 100n).toLocaleString('zh-CN') + '.' + String(cents % 100n).padStart(2,'0');
        const time = node('span',null,'countdown');
        info.append(node('strong','待付款　' + amount), time,
            node('small','结算组 ' + first.groupId + ' · 共 ' + orders.length + ' 笔订单 · 仅限本地模拟'));
        const pay = node('button','模拟付款','submit');
        const cancel = node('button','取消整组订单','flow-link');
        box.append(info,pay,cancel,node('span',null,'flow-feedback'));
        const path = 'me/groups/' + first.groupId;
        pay.onclick = () => {
            if (confirm('确认模拟支付整组 ' + amount + '？不会发生真实扣款。'))
                update(box,path + '/pay',{},refresh);
        };
        cancel.onclick = () => {
            if (confirm('确认取消本组全部 ' + orders.length + ' 笔订单并释放库存？此操作无法撤销。'))
                update(box,path + '/cancel',{},refresh);
        };

        function tick() {
            const seconds = Math.min(900, Math.max(0, Math.floor((first.deadlineMs - Date.now() - clockOffset)/1000)));
            if (seconds > 0) {
                time.textContent = '剩余 ' + String(Math.floor(seconds/60)).padStart(2,'0') + ':' +
                    String(seconds%60).padStart(2,'0');
                setTimeout(() => { if (box.isConnected) tick(); },1000);
                return;
            }
            time.textContent = '付款时间已到';
            pay.hidden = cancel.hidden = true;
            onDeadline?.();
            const reload = node('button','刷新订单','action');
            reload.onclick = refresh;
            box.append(reload);
        }
        tick();
        return box;
    }

    function history(path) {
        const details = node('details',null,'order-events');
        const list = node('ol');
        details.append(node('summary','订单记录'),list);
        details.ontoggle = async () => {
            if (!details.open) return;
            list.textContent = '读取中…';
            try {
                const response = await Gogo.userRequest('/api/' + path + '/events',{cache:'no-store'});
                if (!response) return;
                if (!response.ok) throw new Error();
                const entries = await response.json();
                list.replaceChildren(...entries.map(event => {
                    const title = !event.fromStatus && event.toStatus !== 'UNPAID' ?
                        '历史订单迁入 · ' + labels[event.toStatus] : labels[event.toStatus];
                    return node('li',stamp(event.createdAt) + '　' + title);
                }));
            } catch { list.textContent = '无法读取记录，请重新登录或刷新。'; }
        };
        return details;
    }

    function details(order, merchant, refresh, info) {
        const panel = node('div',null,'order-flow');
        const path = (merchant ? 'merchant' : 'me') + '/orders/' + order.orderId;
        if (order.paidAt) (info || panel).append(node('span','模拟支付于 ' + stamp(order.paidAt)));
        if (order.trackingNo) panel.append(node('strong','物流单号 ' + order.trackingNo + '　' + stamp(order.shippedAt) + ' 发货'));
        if (merchant && order.orderStatus === 'TO_SHIP') {
            if (order.refundStatus === 'PENDING' || order.dispute?.status === 'PENDING') {
                panel.append(node('span','退款审核中，暂停发货。'));
            } else {
                const form = node('form',null,'shipping-form');
                const input = node('input');
                input.required = true;
                input.maxLength = 64;
                input.placeholder = '输入物流单号';
                input.setAttribute('aria-label','订单 ' + order.orderId + ' 物流单号');
                form.append(input,node('button','确认发货','submit'));
                form.onsubmit = event => {
                    event.preventDefault();
                    if (confirm('确认按物流单号 ' + input.value.trim() + ' 发货？'))
                        update(panel,path + '/ship',{trackingNo:input.value.trim()},refresh);
                };
                panel.append(form);
            }
        }
        const returned = order.returnRequest?.status === 'INSPECTION_FAILED';
        const canReceive = returned || !order.returnRequest || ['REJECTED','WITHDRAWN','EXPIRED'].includes(order.returnRequest.status);
        if (!merchant && order.orderStatus === 'SHIPPED' && canReceive && order.dispute?.status !== 'PENDING') {
            const receive = node('button',returned ? '确认已取回商品' : '确认收货','submit');
            receive.onclick = () => {
                if (confirm(returned ? '已取回验收未通过的全部商品？' : '已收到本店订单中的全部商品？')) update(panel,path + '/receive',{},refresh);
            };
            panel.append(receive);
        }
        panel.append(history(path),node('span',null,'flow-feedback'));
        return panel;
    }
    return {payment,details,labels};
})();
