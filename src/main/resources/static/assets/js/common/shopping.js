export const photo = item => Gogo.picture(item);

export const cents = item => BigInt(Math.round(item.unitPrice * 100)) * BigInt(item.quantity);
export const sum = items => items.reduce((total,p) => total + cents(p), 0n);
export const money = value => '¥' + (value / 100n).toLocaleString('zh-CN') + '.' + String(value % 100n).padStart(2,'0');
export const unit = item => money(cents({...item, quantity:1}));

export function groupByShop(items) {
    const shops = new Map();
    for (const item of items) {
        if (!shops.has(item.shopId)) shops.set(item.shopId, []);
        shops.get(item.shopId).push(item);
    }
    return shops;
}
