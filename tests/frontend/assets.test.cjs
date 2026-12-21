const test = require('node:test');
const assert = require('node:assert/strict');
const {readdirSync,statSync} = require('node:fs');
const {join} = require('node:path');
const {read,root,page} = require('./page.cjs');

function references(file,source) {
    // 同时扫描页面引用、JS 模块依赖、运行时图标和样式表里的相对路径。
    const quoted = /["']((?:\.*\/)?[\w./-]+\.(?:js|css|svg|png|jpe?g|webp|ico|woff2?)(?:[?#][^"'\s]*)?)["']/gi;
    const css = /url\(\s*([^"')\s]+)\s*\)/gi;
    const refs = [...source.matchAll(quoted)];
    if (file.endsWith('.css')) refs.push(...source.matchAll(css));
    return refs.map(([,path]) => new URL(path,'https://test.invalid/'+file));
}

const release = references('profile.html',read('profile.html')).find(url => url.pathname.endsWith('/account.js')).search;

function check(file,source) {
    const paths = [];
    for (const url of references(file,source)) {
        if (url.origin !== 'https://test.invalid') continue;
        assert.equal(url.search,release,file+' 引用了不同版本的 '+url.pathname);
        assert.ok(statSync(join(root,url.pathname)).isFile(),file+' 缺少 '+url.pathname);
        paths.push(url.pathname);
    }
    return paths;
}

test('所有入口、依赖模块、CSS 背景和图标使用同一发布版本且文件存在',() => {
    assert.match(release,/^\?v=\d{8,}$/);
    assert.notEqual(release,'?v=2026121706','分页页面不能复用第六轮的全量列表脚本');
    assert.notEqual(release,'?v=20261217071','商城不能复用 7.1 的集中刷新脚本');
    assert.notEqual(release,'?v=202612180721','商城不能复用 7.2 的双连接脚本');
    assert.notEqual(release,'?v=202612180731','运行监控不能复用 7.3 的后台脚本');
    assert.notEqual(release,'?v=202612180801','商品详情、店铺和缓存监控不能复用第八轮脚本');
    assert.notEqual(release,'?v=202612180901','短错峰版不能复用旧回查等待脚本');
    assert.notEqual(release,'?v=202612180902','限流反馈和图片校验不能复用第九轮脚本');
    assert.notEqual(release,'?v=202612201001','换号保护和故障恢复不能复用第十轮脚本');
    assert.notEqual(release,'?v=202612201201','按库存通知回查商品不能复用第十二轮脚本');
    assert.notEqual(release,'?v=202612211601','库存分开回查和超时恢复不能复用旧目录脚本');
    const assets = new Set();
    for (const path of readdirSync(root,{recursive:true})) {
        if (!/\.(html|css|js)$/.test(path)) continue;
        const file = path.replaceAll('\\','/');
        const paths = check(file,read(file));
        for (const name of paths) assets.add(name);
        if (file === 'assets/js/customer/account.js') {
            assert.ok(paths.includes('/assets/js/common/request.js'));
            assert.ok(paths.includes('/assets/js/customer/addresses.js'));
        }
    }
    for (const file of ['js/common/ui.js','js/merchant/order-pages.js','js/customer/product-catalog.js',
        'css/catalog.css','css/storefront.css','js/admin/operations.js','css/operations.css','images/brand/product-sprite.jpg',
        'images/brand/icons.svg','images/brand/bag.svg','css/common.css']) {
        assert.ok(assets.has('/assets/'+file),file);
    }
    const icon = page('/profile.html').gogo.icon('shop');
    assert.equal(icon.firstElementChild.attrs.href,'/assets/images/brand/icons.svg'+release+'#shop');
});

test('漏标的模块、旧版图标、错误位置的版本参数和无版本 CSS 均会被检出',() => {
    for (const [file,source] of [
        ['assets/js/customer/account.js',"import {customer} from '../common/request.js'"],
        ['assets/js/common/ui.js',"const path = '/assets/images/brand/icons.svg?v=12#'"],
        ['assets/js/common/ui.js',"const path = '/assets/images/brand/icons.svg#shop"+release+"'"],
        ['assets/css/product.css',"a{background:url(../images/brand/product-sprite.jpg)}"],
        ['profile.html','<link rel="stylesheet" href="/assets/css/common.css">']
    ]) assert.throws(() => check(file,source),/不同版本/);
});
