import {el} from './request.js';

export function photo(item) {
    const box = el('div', null, 'photo');
    if (item.hasImage) {
        const img = el('img');
        img.alt = '';
        img.src = '/products/' + item.productId + '/image?v=' + item.editVersion;
        box.append(img);
    } else {
        box.dataset.product = item.productId;
        const cell = item.productId >= 1001 && item.productId <= 1008 ? item.productId - 1001 : 8;
        box.style.setProperty('--x', (cell % 3) * 50 + '%');
        box.style.setProperty('--y', Math.floor(cell / 3) * 50 + '%');
    }
    return box;
}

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
