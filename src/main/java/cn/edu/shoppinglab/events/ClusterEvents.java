package cn.edu.shoppinglab.events;

import cn.edu.shoppinglab.cluster.ClusterStore;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.BiConsumer;
import tools.jackson.core.StreamReadFeature;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.json.JsonMapper;

/** 受众标识只在节点间传输，浏览器仍只收到自己有权订阅的主题。 */
final class ClusterEvents {
    private static final JsonMapper JSON = JsonMapper.builder()
            .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).build();
    private static final Map<String, Set<String>> TOPICS = Map.of(
            "catalog", Set.of("catalog"),
            "customer", Set.of("cart", "orders", "messages", "profile"),
            "merchant", Set.of("orders", "products", "messages", "shop"),
            "admin", Set.of("orders", "products", "messages", "platform"));
    private final String source = UUID.randomUUID().toString();
    private final BiConsumer<Audience, Set<String>> deliver;
    final ClusterStore store;

    ClusterEvents(ClusterStore store, BiConsumer<Audience, Set<String>> deliver) {
        this.store = store;
        this.deliver = deliver;
    }

    void publish(Audience audience, Set<String> topics) {
        store.publish(JSON.writeValueAsString(Map.of("source", source, "scope", audience.scope(),
                "id", audience.id(), "topics", topics)));
    }

    void receive(String payload) {
        if (payload == null || payload.length() > 1024) return;
        Object decoded;
        try {
            decoded = JSON.readValue(payload, Object.class);
        } catch (tools.jackson.core.JacksonException malformed) {
            return;
        }
        // 不允许把字符串或浮点数自动转为用户号或店铺号。任一主题有误就丢弃整条。
        if (!(decoded instanceof Map<?, ?> frame) || frame.size() != 4
                || !(frame.get("source") instanceof String origin) || source.equals(origin)
                || !origin.matches("[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
                || !(frame.get("scope") instanceof String scope)
                || !(frame.get("id") instanceof Number number)
                || !(number instanceof Integer || number instanceof Long)
                || !(frame.get("topics") instanceof List<?> values) || values.isEmpty()) return;
        long id = number.longValue();
        var allowed = TOPICS.get(scope);
        if (allowed == null || (scope.equals("admin") || scope.equals("catalog") ? id != 0 : id <= 0)) return;
        Set<String> topics = new LinkedHashSet<>();
        for (var value : values) {
            if (!(value instanceof String topic) || !allowed.contains(topic) || !topics.add(topic)) return;
        }
        deliver.accept(new Audience(scope, id), topics);
    }
}
