package cn.edu.shoppinglab.cluster;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.function.Consumer;

/** 共享会话及跨节点通知的唯一入口。订阅与会话读写使用不同连接。 */
public interface ClusterStore {
    void checkAvailable();
    void create(String sessionId, long userId, long ttlSeconds);
    Long find(String sessionId, long ttlSeconds);
    void delete(String sessionId);
    boolean isCurrent(String sessionId, long userId);
    boolean ready();
    void listen(Consumer<String> message, Consumer<String> revoked, Runnable disconnected);
    void publish(String payload);

    static String fingerprint(String sessionId) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(sessionId.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }
}
