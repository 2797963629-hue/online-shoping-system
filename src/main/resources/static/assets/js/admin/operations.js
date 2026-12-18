// 只接受约定的聚合数字，先校验再替换，避免半份快照覆盖上次成功采样。
function renderOperations(root, sample) {
    const {node,icon} = Gogo;
    const fields = ['sampledAt','uptimeSeconds','heapUsedBytes','heapMaxBytes','activeStreams',
        'requests60s','errors60s','slowRequests60s','slowSql60s','overdueGroups','oldestOverdueSeconds'];
    const pool = ['poolActive','poolMax','poolPending'];
    const hasPool = !pool.every(key => sample[key] === null);
    if (hasPool) fields.push(...pool);
    const time = new Date(sample.sampledAt);
    if (fields.some(key => !Number.isSafeInteger(sample[key]) || sample[key] < 0) ||
        !Number.isFinite(time.getTime())) throw new Error('监控读数无效');

    const number = value => value.toLocaleString('zh-CN');
    const pad = value => String(value).padStart(2,'0');
    const stamp = [time.getFullYear(),pad(time.getMonth()+1),pad(time.getDate())].join('-') + ' ' +
        [time.getHours(),time.getMinutes(),time.getSeconds()].map(pad).join(':');
    const {requests60s,errors60s,slowRequests60s,slowSql60s,overdueGroups,oldestOverdueSeconds,poolPending} = sample;
    const waiting = overdueGroups > 0 && oldestOverdueSeconds >= 10;
    const alerts = [];
    if (errors60s) alerts.push('最近 60 秒有 ' + number(errors60s) + ' 次请求返回 5xx，请排查服务端错误。');
    if (poolPending) alerts.push('当前有 ' + number(poolPending) + ' 个线程等待数据库连接，请检查连接占用。');
    if (waiting) alerts.push('关单积压中最久已等待 ' + number(oldestOverdueSeconds) + ' 秒，达到 10 秒提醒阈值。');
    if (slowRequests60s) alerts.push('最近 60 秒有 ' + number(slowRequests60s) + ' 次慢请求，耗时达到 300 ms。');
    if (slowSql60s) alerts.push('最近 60 秒有 ' + number(slowSql60s) + ' 次慢 SQL，执行耗时达到 200 ms。');

    const meta = node('div',null,'ops-meta');
    const state = node('strong',alerts.length ? alerts.length + ' 项提醒' :
        hasPool ? '未触发告警' : '部分指标可用','ops-state');
    state.setAttribute('role','status');
    meta.append(state,node('span','采样时间　' + stamp),node('span','当前实例 · 每 10 秒自动刷新','ops-auto'));
    const report = [meta];
    if (alerts.length) {
        const list = node('ul',null,'ops-alerts');
        for (const text of alerts) list.append(node('li',text,'ops-alert'));
        report.push(list);
    }

    function metric(name,count,note,symbol,tone,issue) {
        const box = node('div',null,'ops-metric' + (issue ? ' ops-warn' : ''));
        const label = node('div',name,'ops-label');
        const disc = node('span',null,'disc ' + tone);
        disc.append(icon(symbol));
        label.append(disc);
        const value = node('strong',number(count));
        value.append(node('small','次'));
        box.append(label,value,node('span',note,'ops-note'));
        return box;
    }

    const activity = node('section',null,'ops-panel');
    const metrics = node('div',null,'ops-metrics');
    metrics.append(
        metric('业务请求',requests60s,'已完成的 HTTP 请求','pulse','blue'),
        metric('服务端错误',errors60s,'HTTP 5xx','alert','red',errors60s),
        metric('慢请求',slowRequests60s,'耗时 ≥ 300 ms','clock','amber',slowRequests60s),
        metric('慢 SQL',slowSql60s,'MyBatis 执行 ≥ 200 ms','database','green',slowSql60s)
    );
    activity.append(node('h2','最近 60 秒'),metrics);

    const resources = node('section',null,'ops-panel ops-resources');
    resources.append(node('h2','资源占用'));
    function meter(label,used,max,format,note) {
        const row = node('div',null,'ops-meter');
        const text = node('div',label,'ops-label');
        text.append(node('strong',format(used) + ' / ' + format(max)));
        row.append(text);
        if (max > 0) {
            const bar = node('progress');
            bar.setAttribute('aria-label',label);
            bar.max = max;
            bar.value = used;
            row.append(bar);
        }
        row.append(node('span',note,'ops-note'));
        resources.append(row);
    }
    const mib = bytes => (bytes / 1048576).toLocaleString('zh-CN',{maximumFractionDigits:1}) + ' MiB';
    meter('JVM 堆内存',sample.heapUsedBytes,sample.heapMaxBytes,mib,'已使用 / 上限');
    if (hasPool) {
        meter('数据库连接池',sample.poolActive,sample.poolMax,number,
            '活跃 / 上限　·　' + number(poolPending) + ' 个线程等待连接');
    } else resources.append(node('p','数据库连接池读数暂不可用','ops-note ops-meter'));

    const system = node('section',null,'ops-panel');
    const facts = node('dl',null,'ops-facts');
    function fact(label,value,issue) {
        const field = node('div',null,issue ? 'ops-warn' : '');
        field.append(node('dt',label),node('dd',value));
        facts.append(field);
    }
    const seconds = sample.uptimeSeconds;
    const uptime = seconds < 60 ? seconds + ' 秒' : seconds < 3600 ?
        Math.floor(seconds/60) + ' 分 ' + seconds%60 + ' 秒' :
        (seconds >= 86400 ? Math.floor(seconds/86400) + ' 天 ' : '') +
        Math.floor(seconds/3600)%24 + ' 小时 ' + Math.floor(seconds/60)%60 + ' 分';
    fact('持续运行',uptime);
    fact('SSE 实时连接',number(sample.activeStreams) + ' 条');
    fact('到期未关闭',number(overdueGroups) + ' 个结算组',waiting);
    fact('最久等待关单',number(oldestOverdueSeconds) + ' 秒',waiting);
    system.append(node('h2','实例与关单'),facts);
    const pair = node('div',null,'ops-pair');
    pair.append(resources,system);
    report.push(activity,pair,node('p','只统计当前实例，重启后重新计数。业务请求不含 SSE 长连接、静态资源和监控采样。','ops-note ops-scope'));
    root.dataset.state = alerts.length ? 'warn' : hasPool ? 'ok' : 'partial';
    root.replaceChildren(...report);
}

function renderCacheMetrics(root, sample, receivedAt) {
    const {node} = Gogo;
    const modes = {off:'已关闭',local:'仅本地',redis:'仅 Redis',tiered:'多级 · 本地 + Redis'};
    if (typeof sample.mode !== 'string' || !Object.hasOwn(modes,sample.mode)) throw new Error('缓存模式无效');
    const panel = node('section',null,'ops-panel');
    const head = node('div',null,'ops-cache-head');
    const time = new Date(receivedAt).toLocaleTimeString('zh-CN',{hour12:false});
    const state = node('span','读取时间　' + time,'ops-state');
    state.setAttribute('role','status');
    head.append(node('h2','商品缓存'),node('span',modes[sample.mode],'ops-mode'),state);
    const grid = node('div',null,'ops-metrics');
    function group(title, entries) {
        const box = node('div',null,'ops-metric');
        const list = node('dl');
        for (const [label,value] of entries) {
            if (!Number.isSafeInteger(value) || value < 0) throw new Error('缓存读数无效');
            list.append(node('dt',label),node('dd',value.toLocaleString('zh-CN')));
        }
        box.append(node('h3',title),list);
        grid.append(box);
    }
    group('L1 · 本地缓存', [['命中',sample.l1Hits],['未命中',sample.l1Misses],['并发合并',sample.l1Coalesced]]);
    group('L2 · Redis', [['命中',sample.l2Hits],['未命中',sample.l2Misses],['访问错误',sample.l2Errors]]);
    group('加载与失效', [['数据库加载',sample.dbLoads],['主动失效',sample.invalidations],['本地淘汰',sample.l1Evictions]]);
    group('本地容量', [['当前条目',sample.l1Entries],['列表页上限',sample.pageLimit],['详情页上限',sample.detailLimit]]);
    panel.append(head,grid,node('p','次数按当前进程累计，重启后清零。并发合并指多个请求共用一次加载。','ops-note'));
    root.dataset.state = 'ok';
    root.replaceChildren(panel);
}

// 两类读数共用刷新节奏，分别管理请求、超时和上次成功的快照。
function operationsSource(root,{path,label,render,serverTime},{headers,deny,visible,interval}) {
    let pending, timeoutTimer, staleTimer, sampledAt;

    function clear() {
        clearTimeout(timeoutTimer);
        clearTimeout(staleTimer);
        pending?.abort();
        pending = null;
        sampledAt = null;
        delete root.dataset.state;
        root.removeAttribute('aria-busy');
        root.replaceChildren();
    }
    function stale(reason) {
        clearTimeout(staleTimer);
        root.dataset.state = 'stale';
        const state = root.querySelector('.ops-state');
        if (state) state.textContent = reason ? reason + '，数据已过期' : '数据已过期';
        else root.replaceChildren(Gogo.node('p',label + (reason || '采样失败') + '，请点击刷新数据重试，或等待自动刷新。','ops-empty'));
    }
    async function refresh() {
        if (!visible() || pending) return;
        const request = pending = new AbortController();
        const current = () => pending === request && visible();
        root.setAttribute('aria-busy','true');
        if (sampledAt == null) root.replaceChildren(Gogo.node('p','正在读取' + label + '…','ops-empty'));
        // 连接无响应也必须结束本轮，确保后续能检测到服务恢复。
        timeoutTimer = setTimeout(() => {
            if (!current()) return;
            pending = null;
            request.abort();
            root.removeAttribute('aria-busy');
            stale('采样超时');
        },15000);
        try {
            const response = await fetch(path,{
                cache:'no-store',headers:headers(),signal:request.signal
            });
            if (!current()) return;
            if (response.status === 401 || response.status === 403) {
                deny(response.status);
                return;
            }
            if (!response.ok) return stale('刷新失败');
            const data = await response.json();
            if (!current()) return;
            // 只比较服务端采样时间。缓存接口没有该字段，按本次读取时间显示，顺序由请求身份保证。
            const now = Date.now();
            const time = serverTime ? data.sampledAt : now;
            const age = now - time;
            if (serverTime && (age < -2 * interval || (sampledAt != null && time < sampledAt))) return stale('采样时间异常');
            render(root,data,time);
            sampledAt = time;
            clearTimeout(staleTimer);
            // 跨过两个采样间隔仍未收到新数据，不能继续显示正常状态。
            const remaining = 2 * interval - Math.max(0,age);
            if (remaining <= 0) stale();
            else staleTimer = setTimeout(stale,remaining);
        } catch {
            if (current()) stale('刷新失败');
        } finally {
            if (pending === request) {
                clearTimeout(timeoutTimer);
                pending = null;
                root.removeAttribute('aria-busy');
            }
        }
    }
    return {refresh,clear};
}

// 监控不订阅业务事件。计时器只在当前管理员可见的监控页上运行。
function createOperations(root,{headers,deny}) {
    const report = Gogo.node('div',null,'ops-report');
    const cache = Gogo.node('div',null,'ops-cache');
    let active = false, pollTimer;
    const controls = {
        headers,interval:10000,
        visible:() => active && !document.hidden && !root.hidden,
        deny(status) { leave(); deny(status); }
    };
    const system = operationsSource(report,{
        path:'/api/admin/operations',label:'运行指标',render:renderOperations,serverTime:true
    },controls);
    const metrics = operationsSource(cache,{
        path:'/api/admin/cache-metrics',label:'商品缓存',render:renderCacheMetrics,serverTime:false
    },controls);
    function clear() {
        clearTimeout(pollTimer);
        system.clear();
        metrics.clear();
        root.replaceChildren();
    }
    function leave() {
        active = false;
        clear();
    }
    function refresh() {
        if (!controls.visible()) return;
        if (!root.contains(report)) root.replaceChildren(report,cache);
        clearTimeout(pollTimer);
        pollTimer = setTimeout(refresh,controls.interval);
        const request = system.refresh();
        metrics.refresh();
        return request;
    }
    document.addEventListener('visibilitychange',() => {
        if (!active) return;
        if (document.hidden) clear();
        else refresh();
    });
    window.addEventListener('pagehide',leave);
    return {
        enter() { active = true; return refresh(); },
        leave,refresh
    };
}
