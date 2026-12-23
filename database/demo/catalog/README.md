# 千件商品演示目录

本目录用于本机教学演示。先停写并备份，确认目标是本机 `shopping_lab`，并按[数据库说明](../../README.md)完成迁移 14。迁移会独立提交，导入脚本只处理数据。新装实例使用当前整库初始化脚本即可。

| 起点 | 新商品 | 完成后 |
| --- | ---: | --- |
| 初始 8 件加上原演示包 100 件，共 6 店 | 892 | 1000 件、39 店、18 类 |
| 上述数据外另有 3 件本机商品，共 7 店 | 889 | 1000 件、40 店、18 类 |

表中为商品总数。整库初始化脚本中「棉布手提袋」默认下架，按原状态保留，在全新实例复现时可见商品为 999 件。本机扩容前 111 件均可见，扩容后 1000 件均可见。

## 在另一台电脑复现

在项目根目录运行，替换为自己的 MySQL 端口。事先通过环境变量 `SHOP_DB_USER` 和 `SHOP_DB_PASSWORD` 提供本机凭据。仅在尚未导入原 100 件时运行第一条数据导入命令。

```powershell
python -m pip install "PyMySQL[rsa]" Pillow
python -B database/demo/import_catalog.py --port 3306
python -B database/demo/expand_catalog.py --port 3306
```

有额外本机商品时，给最后一条命令追加 `--extra <本机补充清单路径>`。补充清单为 UTF-8 CSV，表头与 [legacy.csv](legacy.csv) 相同，每件一行，用店名和商品名共同匹配。已存图的商品可留空 `image_id`，缺图的要在该 CSV 同目录放入对应的 `<image_id>.jpg`。请将本机资料、凭据和备份保存在仓库外。

导入时会检查旧品匹配、数量、名称、账号、图片和期初流水。旧品只补空白介绍、规格与缺图，每件有变更的商品增加一次编辑版本。新店各有一个具备商家与顾客角色的店主账号和一条退货地址。每件新商品有一条期初库存流水。发现冲突时检查报错和基线，切勿清空业务库重试。成功后重复执行会检查批次标识、归属和期初数量，返回 `SKIPPED_ALREADY_LOADED`，保留导入后的交易和编辑结果。

完成后运行[当前库核验](../../verification/verify_current_schema.sql)与[逐单库存核验](../../verification/verify_order_stock.sql)，再启动应用。可在商城搜索「猫抓架」或「转椅」，也可在商家工作台使用 [shops.csv](shops.csv) 中的 `demo_a01` 至 `demo_c11` 等账号，教学口令沿用[原演示包](../../README.md#可选的商城展示数据)。请勿在公网环境使用这组共享口令。

## 数据来源与改动

新增商品选自 [Amazon Berkeley Objects (ABO)](https://amazon-berkeley-objects.s3.amazonaws.com/index.html)，按 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 使用。数据和图片归功于 **Amazon.com**。数据集、归档及基准由 Matthieu Guillaumin、Thomas Dideriksen、Kenan Deng、Himanshu Arora、Arnab Dhua、Xi (Brian) Zhang、Tomas Yago-Vicente、Jasmine Collins、Shubham Goel、Jitendra Malik 构建。相关论文为 Collins 等人的 [ABO: Dataset and Benchmarks for Real-World 3D Object Understanding](https://arxiv.org/abs/2110.06199)（CVPR 2022）。

- [products.csv](products.csv) 的 `source_id` 对应 ABO 商品元数据 `item_id`，`image_id` 对应 `main_image_id`。根据图片索引核对编号，取得 Amazon 同编号的商品缩略图，以 `<image_id>.jpg` 收入 [images.zip](images.zip)。导入后由系统的图片接口从数据库读取，浏览时无需访问 Amazon。
- 中文品名、介绍和规格经过翻译、筛选、改写与单位换算，部分描述按图片整理。店铺、售后信息、人民币售价和库存为演示设定，未取得品牌背书。各店商品交错排列，按距 1000 件的差额从头选取。最后三件在 111 件基线上仅作为备选。
- [legacy.csv](legacy.csv) 对应原始 8 件及[原演示包](../products.csv)的 100 件商品。图片包另含 8 张从项目原有 [商品拼图](../../../src/main/resources/static/assets/images/brand/product-sprite.jpg) 按原位拆出的 JPEG。原 100 件保留原有 [DummyJSON](https://dummyjson.com/docs/products) 图片和[许可说明](../DummyJSON-LICENSE.txt)。旧品补充规格按现有品名和图示整理，仅供演示。
