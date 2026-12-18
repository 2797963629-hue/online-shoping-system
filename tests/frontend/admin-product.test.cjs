const test = require('node:test');
const assert = require('node:assert/strict');
const {page} = require('./page.cjs');

function preview(fields) {
    const p = page('/admin.html#products');
    p.get('detail').append(p.document.createElement('button'));
    for (const [,src] of p.html.matchAll(/<script src="\/assets\/js\/([^?"]+)/g)) {
        if (src !== 'common/ui.js') p.script(src);
    }
    p.run('productDetail')({
        productId:1010,productName:'釉面茶杯',shopId:8,shopName:'日用小店',
        categoryId:3,categoryName:'餐具',unitPrice:28,stockQty:5,isActive:true,
        enabled:true,status:'ON_SALE',blocked:false,blockReason:null,lastLogId:null,
        hasImage:false,...fields
    });
    assert.equal(p.get('detail').open,true);
    return p.get('detail-body');
}

test('商品监管可查看完整的多行介绍和规格，商家提交的标记只按文字显示',() => {
    const description = '<img src=x>\n' + '釉'.repeat(1988);
    const specifications = '容量 200 ml\n' + '杯'.repeat(490);
    const dialog = preview({description,specifications});
    assert.ok(dialog.textContent.includes(description));
    assert.ok(dialog.textContent.includes(specifications));
    assert.equal(dialog.querySelector('img'),null);
    assert.match(dialog.textContent,/平台下架/);
});

test('旧商品缺少描述或规格时标明未填写，保留原有下架原因与解除限制入口',() => {
    const dialog = preview({specifications:'   ',blocked:true,status:'BLOCKED',blockReason:'资料不完整'});
    assert.match(dialog.textContent,/商品描述未填写/);
    assert.match(dialog.textContent,/商品规格未填写/);
    assert.doesNotMatch(dialog.textContent,/undefined|null/);
    assert.match(dialog.textContent,/资料不完整/);
    assert.match(dialog.textContent,/解除限制/);
});
