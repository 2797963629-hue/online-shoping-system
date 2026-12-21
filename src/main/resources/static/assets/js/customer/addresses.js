import {$, el, api, feedback} from '../common/request.js?v=202612211601';

export async function addressBook(choosing,onDenied) {
    const form = $('address-form');
    let editing, selected, snapshot, busy = false, version = 0, disposed = false;
    const status = $('address-status');
    // 个人中心和结算页都要清理旧地址，并丢弃失效前发起的读取。
    function dispose() {
        disposed = true;
        editing = selected = snapshot = null;
        form.reset();
        form.hidden = $('book').hidden = true;
        $('address-list').replaceChildren();
        status.textContent = '';
    }
    function inactive(error) {
        if (disposed) return true;
        if (error.status !== 401 && error.status !== 403) return false;
        onDenied(error);
        return true;
    }
    function open(value) {
        if (disposed) return;
        form.reset();
        status.textContent = '';
        editing = value;
        $('form-title').textContent = value ? '编辑地址' : '新增地址';
        if (value) for (const name of ['recipient','phone','location']) form.elements[name].value = value[name];
        form.hidden = false;
        form.elements.recipient.focus();
    }

    async function change(action, preferred) {
        if (busy || disposed) return;
        ++version;
        $('book').inert = busy = true;
        try {
            await action();
            if (disposed) return;
            form.hidden = true;
            await load(preferred);
        } catch (error) {
            if (!inactive(error)) status.textContent = error.network ? '网络异常，请刷新核对地址。' : error.message;
        } finally { if (!disposed) $('book').inert = busy = false; }
    }

    async function load(preferred, silent = false) {
        if (disposed) return;
        const current = version;
        if (silent && busy) return false;
        const entries = await api('me/addresses');
        if (disposed) return;
        if (silent && (current !== version || busy || $('book').inert)) return false;
        if (silent && ($('book').hidden || !form.hidden)) return;
        const signature = JSON.stringify(entries);
        if (silent && signature === snapshot) return;
        snapshot = signature;
        // 结算途中地址被另一窗口修改时，需要本人重新选定，不能自动改送其他地址。
        selected = silent && choosing ?
            entries.find(a => a.addressId === selected?.addressId && a.revision === selected.revision) :
            entries.find(a => a.addressId === preferred) ?? entries[0];
        $('address-list').replaceChildren();
        for (const address of entries) {
            const row = el('article', null, 'address');
            const label = el('label');
            if (choosing) {
                const radio = el('input');
                radio.type = 'radio';
                radio.name = 'destination';
                radio.checked = address === selected;
                radio.onchange = () => { selected = address; status.textContent = ''; };
                label.append(radio);
            }
            const text = el('span');
            text.append(el('strong',address.recipient + '　' + address.phone),el('span',address.location));
            label.append(text);
            const edit = el('button','编辑','plain');
            edit.onclick = () => open(address);
            const remove = el('button','删除','plain');
            remove.onclick = () => {
                if (confirm('删除该地址？已成交的订单不受影响。')) {
                    change(() => api('me/addresses/' + address.addressId + '?revision=' + address.revision, 'DELETE'),
                           selected?.addressId);
                }
            };
            row.append(label,edit,remove);
            $('address-list').append(row);
        }
        $('book').hidden = false;
        status.textContent = choosing && !selected ? '收货地址已变更，请重新选择。' : '';
        if (!entries.length && !silent) open(null);
    }

    $('new-address').onclick = () => open(null);
    $('cancel-address').onclick = async () => {
        form.hidden = true;
        status.textContent = '';
        try { await load(null,true); } catch (error) { if (!inactive(error)) feedback(error); }
    };
    form.onsubmit = event => {
        event.preventDefault();
        const data = Object.fromEntries(new FormData(form));
        data.revision = editing?.revision;
        const id = editing?.addressId;
        change(() => api(id ? 'me/addresses/' + id : 'me/addresses', id ? 'PUT' : 'POST',data), id);
    };
    await load();
    function selection() {
        if (busy || !form.hidden || !selected) {
            $('book').scrollIntoView({block:'center'});
            throw new Error('请先保存或取消编辑，再选择收货地址。');
        }
        return selected;
    }
    return {selection,sync:() => load(null,true),dispose};
}
