// 整单售后。金额、身份和操作范围由服务端按订单确认。
const afterSale = (() => {
    const labels = {REQUESTED:'待商家审核', AWAITING_RETURN:'待顾客寄回', IN_TRANSIT:'已寄回，待验收',
        REFUNDED:'验收通过，已退款', REJECTED:'退货申请已拒绝', INSPECTION_FAILED:'验收未通过', WITHDRAWN:'退货已撤销'};
    const kinds = {DIRECT:'直接退款', RETURN:'退货申请', INSPECTION:'退货验收'};
    const outcomes = {PENDING:'待平台裁定', APPROVED:'平台支持顾客', REJECTED:'平台维持商家决定'};
    const currency = new Intl.NumberFormat('zh-CN', {style:'currency', currency:'CNY'});
    const money = value => currency.format(value);
    const date = value => value.replace('T',' ').slice(0,16);

    function node(tag, text, cls) {
        const el = document.createElement(tag);
        if (cls) el.className = cls;
        if (text) el.textContent = text;
        return el;
    }

    function promptBox(parent, title) {
        const box = node('details');
        box.append(node('summary',title));
        parent.append(box);
        return box;
    }

    function field(name, label, length, required=true) {
        const wrap = node('label',label);
        const input = node(length > 64 ? 'textarea' : 'input');
        input.name = name;
        input.required = required;
        input.maxLength = length;
        wrap.append(input);
        return wrap;
    }

    function action(parent, path, title, fields, payload, refresh, warning, secondary=false) {
        const form = node('form',null,'after-form');
        const button = node('button',title,secondary ? 'action' : 'submit');
        const feedback = node('span',null,'after-feedback');
        feedback.setAttribute('role','status');
        form.append(...fields,button,feedback);
        parent.append(form);
        form.onsubmit = async event => {
            event.preventDefault();
            if (button.disabled) return;
            const data = Object.fromEntries(new FormData(form));
            for (const input of form.querySelectorAll('input,textarea')) {
                const value = input.value.trim();
                if (input.required && !value) {
                    feedback.textContent = '请完整填写必填项。';
                    input.focus();
                    return;
                }
                data[input.name] = value;
            }
            if (warning && !confirm(warning)) return;
            const block = form.closest('.after-panel');
            const controls = block.querySelectorAll('button,input,textarea');
            controls.forEach(el => el.disabled = true);
            feedback.textContent = '正在提交…';
            try {
                const response = await fetch('/api/' + path, {
                    method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({...data,...payload})
                });
                if (!response.ok) {
                    const problem = await response.json().catch(() => ({}));
                    feedback.textContent = problem.detail || '操作未完成，请刷新页面并检查登录状态。';
                    return;
                }
                feedback.textContent = '已提交，正在更新…';
                await refresh();
            } catch {
                feedback.textContent = '连接中断，请刷新查看最新进度。';
            } finally {
                controls.forEach(el => el.disabled = false);
            }
        };
    }

    function dispute(order) {
        const d = order.dispute;
        const message = node('div',null,'after-decision');
        message.append(node('strong',kinds[d.kind] + ' · ' + outcomes[d.status]),
            node('p','申诉说明　' + d.evidence));
        if (d.decisionNote) message.append(node('p','裁定依据　' + d.decisionNote + ' · ' + date(d.decidedAt)));
        if (d.kind === 'INSPECTION' && d.status === 'APPROVED')
            message.append(node('p','已整单退款，未增加可售库存。'));
        return message;
    }

    function progress(panel, order) {
        const row = order.returnRequest;
        panel.append(node('strong',labels[row.status] + ' · ' + money(row.refundAmount),'after-title'),
            node('p','申请退货　' + date(row.requestedAt) + ' · ' + row.reason));
        if (row.returnAddress && row.status !== 'WITHDRAWN') panel.append(node('p','寄回地址　' + row.returnAddress));
        if (row.rejectionReason) panel.append(node('p','拒绝原因　' + row.rejectionReason));
        if (row.sentAt) panel.append(node('p','寄回物流　' + row.carrier + ' · ' + row.trackingNo + ' · ' + date(row.sentAt)));
        if (row.inspectedAt) panel.append(node('p','验收记录　' + date(row.inspectedAt) +
            (row.inspectionNote ? ' · ' + row.inspectionNote : ' · 全部商品验收合格')));
        if (row.withdrawnAt) panel.append(node('p','撤销时间　' + date(row.withdrawnAt)));
    }

    function customer(order, refresh) {
        const panel = node('section',null,'after-panel');
        const row = order.returnRequest;
        const path = 'me/orders/' + order.orderId;
        const shipped = ['SHIPPED','COMPLETED'].includes(order.orderStatus);
        if (row) progress(panel,order);
        if (order.dispute) panel.append(dispute(order));
        if (shipped && (!row || row.status === 'WITHDRAWN')) {
            const box = promptBox(panel,'申请整单退货退款');
            box.append(node('p','退回本店订单全部 ' + order.quantity + ' 件商品，验收合格后模拟退款 ' +
                money(order.orderAmount) + '。请等待商家提供寄回地址。'));
            action(box,path + '/returns','提交退货申请',[field('reason','退货原因',200)],
                {requestId:crypto.randomUUID()},refresh);
        }
        if (row && ['REQUESTED','AWAITING_RETURN'].includes(row.status)) {
            const route = path + '/returns/' + row.returnId;
            if (row.status === 'AWAITING_RETURN') {
                action(panel,route + '/shipment','提交寄回物流',[field('carrier','快递公司',40),field('trackingNo','寄回单号',64)],
                    {},refresh,'已按上述地址寄回全部商品？提交后无法修改物流单号。');
            }
            action(panel,route + '/withdraw','撤销退货',[],{},refresh,'确认尚未寄出商品并撤销退货？',true);
        }
        let kind;
        if (row?.status === 'REJECTED') kind = 'RETURN';
        if (row?.status === 'INSPECTION_FAILED') kind = 'INSPECTION';
        if (!shipped && !row && order.refundStatus === 'REJECTED') kind = 'DIRECT';
        if (kind && kind !== order.dispute?.kind && order.orderStatus !== 'REFUNDED') {
            const box = promptBox(panel,'申请平台介入');
            action(box,path + '/disputes','提交申诉',[field('evidence','申诉说明及凭证信息',500)],
                {kind,returnId:row?.returnId},refresh,'每个售后环节只能申诉一次，确认提交？');
        }
        return panel;
    }

    function merchant(order, refresh) {
        const panel = node('article',null,'after-panel after-case');
        const row = order.returnRequest;
        panel.append(node('h3','订单 ' + order.orderId + ' · ' + order.loginName),
            node('p',order.items.map(i => i.productName + ' × ' + i.quantity).join('　/　')));
        progress(panel,order);
        if (order.dispute) panel.append(dispute(order));
        const path = 'merchant/orders/' + order.orderId + '/returns/' + row.returnId;
        if (row.status === 'REQUESTED') {
            action(panel,path + '/review','同意寄回',[field('returnAddress','退货地址、收件人及联系方式',300)],
                {decision:'APPROVED'},refresh,'确认退货地址无误？收到退货并验收通过后才退款。');
            action(promptBox(panel,'拒绝退货'),path + '/review','确认拒绝',[field('rejectionReason','拒绝原因',200)],
                {decision:'REJECTED'},refresh,'确认拒绝本次退货？',true);
        }
        if (row.status === 'IN_TRANSIT') {
            action(panel,path + '/inspection','验收通过并退款',[field('note','验收说明（选填）',200,false)],
                {decision:'APPROVED'},refresh,'已收齐并确认这 ' + order.quantity + ' 件商品均可再次销售？将整单退款 ' +
                money(row.refundAmount) + ' 并回补库存。');
            action(promptBox(panel,'验收不合格'),path + '/inspection','提交不合格结果',[field('note','不合格原因',200)],
                {decision:'REJECTED'},refresh,'确认验收不合格？本次不退款、不入库。',true);
        }
        return panel;
    }

    function admin(row, refresh) {
        const panel = node('article',null,'after-panel after-case');
        panel.append(node('h3',row.shopName + ' · 订单 ' + row.orderId + ' · ' + money(row.amount)),
            node('p',kinds[row.kind] + ' · ' + date(row.requestedAt)),
            node('p','申请原因　' + row.reason),node('p','商家反馈　' + row.merchantReason));
        if (row.trackingNo) panel.append(node('p','退货物流　' + row.carrier + ' · ' + row.trackingNo));
        panel.append(dispute({dispute:row}));
        if (row.status !== 'PENDING') return panel;
        const path = 'admin/disputes/' + row.disputeId;
        const fields = [field('note','裁定依据',300)];
        if (row.kind === 'RETURN') fields.push(field('returnAddress','已核实的退货地址、收件人及联系方式',300));
        const result = {DIRECT:'整单退款并回补库存',RETURN:'允许顾客寄回',INSPECTION:'整单退款，不回补库存'}[row.kind];
        action(panel,path,result,fields,{decision:'APPROVED'},refresh,'确认支持顾客并执行「' + result + '」？');
        action(promptBox(panel,'维持商家决定'),path,'驳回申诉',[field('note','驳回依据',300)],
            {decision:'REJECTED'},refresh,'确认驳回申诉并维持商家决定？',true);
        return panel;
    }

    function queue(holder, rows, platform, refresh) {
        const pending = row => platform ? row.status === 'PENDING' : ['REQUESTED','IN_TRANSIT'].includes(row.returnRequest.status);
        const count = rows.filter(pending).length;
        const title = node('h2',(platform ? '售后争议' : '退货验收') + ' · 待处理 ' + count);
        const list = node('div');
        const label = node('label','仅看待处理');
        const check = node('input');
        check.type = 'checkbox';
        label.prepend(check);
        const sorted = rows.slice().sort((a,b) => Number(pending(b))-Number(pending(a)));
        function render() {
            const matched = check.checked ? sorted.filter(pending) : sorted;
            list.replaceChildren(...matched.map(row => platform ? admin(row,refresh) : merchant(row,refresh)));
            if (!matched.length) list.append(node('p',check.checked ? '暂无待处理申请。' : '暂无售后记录。'));
        }
        check.onchange = render;
        const header = node('div',null,'after-heading');
        header.append(title,label);
        holder.replaceChildren(header,list);
        render();
    }

    function statistics(holder, rows, platform) {
        const metrics = [['paidOrders','成交订单'],['sales','销售额'],['refundedOrders','退款订单'],['refunds','退款额'],['netSales','净销售额']];
        const box = node('div',null,'after-stats');
        function line(name, values, total) {
            const item = node('div',null,total ? 'after-stat after-total' : 'after-stat');
            item.append(node('strong',name));
            for (const [key,title] of metrics) {
                const field = node('span',title);
                field.append(node('b', key.endsWith('Orders') ? String(values[key]) : money(values[key])));
                item.append(field);
            }
            box.append(item);
        }
        if (platform) {
            const totals = {};
            for (const [key] of metrics) totals[key] = rows.reduce((sum,r) => sum + Math.round(r[key]*100),0)/100;
            line('全平台',totals,true);
        }
        for (const row of rows) line(row.shopName + ' · ' + row.shopId,row,!platform);
        holder.replaceChildren(node('h2','销售统计'),node('p','累计已付款及历史成交的店铺订单，包含已退款订单。净销售额为销售额减去已完成的退款额。'),box);
    }

    function withdrawRefund(panel,order,refresh) {
        panel.classList.add('after-panel');
        action(panel,'me/orders/' + order.orderId + '/refund/' + order.refundId + '/withdraw','撤销退款申请',
            [],{},refresh,'确认撤销申请？撤销后商家可以继续发货。',true);
    }

    return {labels,customer,queue,statistics,dispute,withdrawRefund};
})();
