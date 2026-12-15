// 与 ProductStatus 枚举对应。售罄的商品依然会出现在商品目录中。
const productStatusLabels = Object.freeze({
    ON_SALE: '在售', SOLD_OUT: '已售罄', INACTIVE: '商家下架',
    BLOCKED: '平台下架', SHOP_PAUSED: '店铺暂停营业'
});
