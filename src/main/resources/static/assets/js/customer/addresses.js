import {$, el, api, customer, feedback} from '../common/request.js';

export async function addressBook(choosing=false) {
    const form = $('address-form');
    let editing, selected, busy = false;
    const status = $('address-status');
    function open(value) {
        form.reset();
        status.textContent = '';
        editing = value;
        $('form-title').textContent = value ? '编辑地址' : '新增地址';
        if (value) for (const name of ['recipient','phone','location']) form.elements[name].value = value[name];
        form.hidden = false;
        form.elements.recipient.focus();
    }

    async function change(action, preferred) {
        if (busy) return;
        $('book').inert = busy = true;
        try {
            await action();
            form.hidden = true;
            await load(preferred);
        } catch (error) {
            status.textContent = error instanceof TypeError ? '网络异常，请刷新核对地址。' : error.message;
        } finally { $('book').inert = busy = false; }
    }

    async function load(preferred) {
        const entries = await api('me/addresses');
        selected = entries.find(a => a.addressId === preferred) ?? entries[0];
        $('address-list').replaceChildren();
        for (const address of entries) {
            const row = el('article', null, 'address');
            const label = el('label');
            if (choosing) {
                const radio = el('input');
                radio.type = 'radio';
                radio.name = 'destination';
                radio.checked = address === selected;
                radio.onchange = () => { selected = address; };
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
        status.textContent = '';
        if (!entries.length) open(null);
    }

    $('new-address').onclick = () => open(null);
    $('cancel-address').onclick = () => { form.hidden = true; status.textContent = ''; };
    form.onsubmit = event => {
        event.preventDefault();
        const data = Object.fromEntries(new FormData(form));
        data.revision = editing?.revision;
        const id = editing?.addressId;
        change(() => api(id ? 'me/addresses/' + id : 'me/addresses', id ? 'PUT' : 'POST',data), id);
    };
    await load();
    return () => {
        if (busy || !form.hidden || !selected) {
            $('book').scrollIntoView({block:'center'});
            throw new Error('请先保存或取消编辑，再选择收货地址。');
        }
        return selected;
    };
}

if (location.pathname === '/addresses.html') customer('next=addresses').then(() => addressBook()).catch(feedback);
