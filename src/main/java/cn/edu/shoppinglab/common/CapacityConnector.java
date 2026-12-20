package cn.edu.shoppinglab.common;

import org.springframework.boot.tomcat.servlet.TomcatServletWebServerFactory;
import org.springframework.boot.web.server.WebServerFactoryCustomizer;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Component;

/** 容量模式缩小 NIO 和 Servlet 响应缓冲，保留请求头、上传及连接限制。 */
@Component
@Profile("capacity")
final class CapacityConnector implements WebServerFactoryCustomizer<TomcatServletWebServerFactory> {
    @Override
    public void customize(TomcatServletWebServerFactory factory) {
        factory.setProtocol(CapacityNioProtocol.class.getName());
        factory.addConnectorCustomizers(connector -> {
            if (!connector.setProperty("socket.appReadBufSize", "2048")
                    || !connector.setProperty("socket.appWriteBufSize", "2048")) {
                throw new IllegalStateException("未能应用 capacity 的 Tomcat NIO 缓冲配置");
            }
        });
    }
}
