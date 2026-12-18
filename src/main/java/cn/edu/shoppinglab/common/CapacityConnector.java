package cn.edu.shoppinglab.common;

import org.springframework.boot.tomcat.servlet.TomcatServletWebServerFactory;
import org.springframework.boot.web.server.WebServerFactoryCustomizer;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;

/** 大量轻量 SSE 连接只需小块 NIO 缓冲。保留 HTTP 请求头、文件、响应体大小限制。 */
@Component
@Profile("capacity")
final class CapacityConnector implements WebServerFactoryCustomizer<TomcatServletWebServerFactory> {
    @Override
    public void customize(TomcatServletWebServerFactory factory) {
        factory.addConnectorCustomizers(connector -> {
            if (!connector.setProperty("socket.appReadBufSize", "2048")
                    || !connector.setProperty("socket.appWriteBufSize", "2048")) {
                throw new IllegalStateException("未能应用 capacity 的 Tomcat NIO 缓冲配置");
            }
        });
    }
}
