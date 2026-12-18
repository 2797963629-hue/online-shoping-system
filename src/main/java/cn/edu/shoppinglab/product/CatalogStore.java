package cn.edu.shoppinglab.product;

/** 公开目录专用的可过期字符串存储。连接错误由调用者统一降级。 */
interface CatalogStore extends AutoCloseable {
    String get(String key);
    void set(String key, String value, int ttlSeconds);
    @Override void close();
}
