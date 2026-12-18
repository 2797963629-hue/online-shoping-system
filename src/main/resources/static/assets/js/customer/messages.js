import {$, api, customer, feedback} from '../common/request.js?v=202612180902';

const root = $('inbox');
const params = new URLSearchParams(location.search);
let inbox;

// 入口只传编号。名称和归属从当前账号有权读取的记录取得，发送时由服务端再次核实。
async function getContext() {
    const channel = params.get('channel');
    if (!channel) return;
    const productId = params.get('productId'), orderId = params.get('orderId');
    if (channel === 'PLATFORM' && !orderId) return {channel};
    if (channel === 'MERCHANT' && validId(productId) && !orderId) {
        const product = await api('/products/' + productId);
        const {shopId,shopName,productName} = product;
        return {channel,shopId,shopName,productId:product.productId,productName};
    }
    if (['MERCHANT','PLATFORM'].includes(channel) && validId(orderId) && !productId) {
        const [order] = await api('me/orders?orderId=' + orderId);
        if (order) return {channel,orderId:order.orderId,shopId:order.shopId,shopName:order.shopName};
    }
    throw new Error('无法关联这条记录，请从商品或订单重新发起咨询。');
}

function validId(value) {
    return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}
function dispose() {
    inbox?.destroy();
    root.replaceChildren();
}
function denied(status) {
    dispose();
    Gogo.count();
    Gogo.unread(0);
    $('message').textContent = '登录状态已变化，请重新登录。';
    $('sign-in').hidden = false;
    $('sign-in').href = Gogo.login('/messages.html');
    if (status === 401) location.replace($('sign-in').href);
}
async function start() {
    const userId = await customer();
    const context = await getContext();
    const id = params.get('conversationId');
    inbox = Inbox.mount(root,{
        scope:'customer',userId,context,conversationId:!context && validId(id) ? Number(id) : undefined,
        onUnread:Gogo.unread,onDenied:denied,
        subscribe(scope,refresh) {
            return Gogo.live(scope,topics=>{
                if (topics.has('*') || topics.has('cart')) Gogo.syncCart(userId);
                return refresh(topics);
            });
        },
        onSelect(id) {
            const url = validId(id) ? '/messages.html?conversationId=' + id : '/messages.html';
            if (url !== Gogo.here()) history.replaceState(null,'',url);
        }
    });
}
window.addEventListener('pagehide',dispose);
start().catch(error => {
    feedback(error.status === 404 ? new Error('商品已下架或订单不存在。') : error);
    if (![401,403].includes(error.status)) {
        $('message').append('　',Gogo.link('/messages.html','返回消息中心',null,'back'));
    }
});
