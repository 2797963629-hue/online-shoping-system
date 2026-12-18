package cn.edu.shoppinglab.common;

import org.apache.catalina.connector.Connector;
import org.apache.coyote.http11.Http11NioProtocol;
import org.apache.tomcat.util.net.NioEndpoint;
import org.junit.jupiter.api.Test;
import org.springframework.boot.tomcat.servlet.TomcatServletWebServerFactory;
import org.springframework.boot.web.server.WebServerFactoryCustomizer;
import org.springframework.boot.web.server.WebServerFactoryCustomizerBeanPostProcessor;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.ClassPathBeanDefinitionScanner;
import org.springframework.core.type.filter.AssignableTypeFilter;

import static org.junit.jupiter.api.Assertions.*;

class CapacityConnectorTest {
    @Test
    void defaultProfileKeepsTomcatBuffers() {
        checkBuffers(8192);
    }

    @Test
    void capacityOnlyReducesNioApplicationBuffers() {
        checkBuffers(2048, "capacity");
    }

    private void checkBuffers(int expected, String... profiles) {
        try (var context = new AnnotationConfigApplicationContext()) {
            context.getEnvironment().setActiveProfiles(profiles);
            var scanner = new ClassPathBeanDefinitionScanner(context, false);
            scanner.addIncludeFilter(new AssignableTypeFilter(WebServerFactoryCustomizer.class));
            scanner.scan("cn.edu.shoppinglab.common");
            context.register(WebServerFactoryCustomizerBeanPostProcessor.class, TomcatServletWebServerFactory.class);
            context.refresh();

            // 直接检查协议处理器持有的真实端点，不调用 init/start，也不绑定端口。
            var endpoint = new NioEndpoint();
            var protocol = new Http11NioProtocol(endpoint);
            var connector = new Connector(protocol);
            int requestHeader = protocol.getMaxHttpRequestHeaderSize();
            int responseHeader = protocol.getMaxHttpResponseHeaderSize();
            int connections = protocol.getMaxConnections();
            int postSize = connector.getMaxPostSize();
            int swallowSize = protocol.getMaxSwallowSize();
            context.getBean(TomcatServletWebServerFactory.class).getConnectorCustomizers()
                    .forEach(customizer -> customizer.customize(connector));

            var socket = endpoint.getSocketProperties();
            assertAll(
                    () -> assertEquals(expected, socket.getAppReadBufSize()),
                    () -> assertEquals(expected, socket.getAppWriteBufSize()),
                    () -> assertEquals(requestHeader, protocol.getMaxHttpRequestHeaderSize()),
                    () -> assertEquals(responseHeader, protocol.getMaxHttpResponseHeaderSize()),
                    () -> assertEquals(connections, protocol.getMaxConnections()),
                    () -> assertEquals(postSize, connector.getMaxPostSize()),
                    () -> assertEquals(swallowSize, protocol.getMaxSwallowSize()));
        }
    }
}
