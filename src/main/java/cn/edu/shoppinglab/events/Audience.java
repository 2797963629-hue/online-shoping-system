package cn.edu.shoppinglab.events;

/** 仅在服务端用于路由，用户号和店铺号均来自已授权的会话或业务数据。 */
record Audience(String scope, long id) {
    static final Audience CATALOG = new Audience("catalog", 0);
    static final Audience ADMIN = new Audience("admin", 0);

    static Audience customer(long user) { return new Audience("customer", user); }
    static Audience merchant(long shop) { return new Audience("merchant", shop); }
}
