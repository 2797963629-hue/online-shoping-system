package cn.edu.shoppinglab.common;

import java.nio.CharBuffer;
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
import org.springframework.test.util.ReflectionTestUtils;

import static org.junit.jupiter.api.Assertions.*;

class CapacityConnectorTest {
    @Test
    void defaultProfileKeepsTomcatBuffers() {
        checkBuffers(8192);
    }

    @Test
    void capacityReducesNioAndServletResponseBuffers() {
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

            // 与工厂一样按协议类名创建连接器，不启动服务器、不绑定端口。
            var factory = context.getBean(TomcatServletWebServerFactory.class);
            var connector = new Connector(factory.getProtocol());
            factory.getConnectorCustomizers().forEach(customizer -> customizer.customize(connector));
            var protocol = assertInstanceOf(Http11NioProtocol.class, connector.getProtocolHandler());
            var endpoint = assertInstanceOf(NioEndpoint.class, ReflectionTestUtils.getField(protocol, "endpoint"));
            var baseline = new Http11NioProtocol();
            var response = connector.createResponse(new org.apache.coyote.Response());
            var output = ReflectionTestUtils.getField(response, "outputBuffer");
            var chars = assertInstanceOf(CharBuffer.class, ReflectionTestUtils.getField(output, "cb"));

            var socket = endpoint.getSocketProperties();
            assertAll(
                    () -> assertEquals(expected, socket.getAppReadBufSize()),
                    () -> assertEquals(expected, socket.getAppWriteBufSize()),
                    () -> assertEquals(expected, response.getBufferSize()),
                    () -> assertEquals(expected, chars.capacity()),
                    () -> assertEquals(baseline.getMaxHttpRequestHeaderSize(), protocol.getMaxHttpRequestHeaderSize()),
                    () -> assertEquals(baseline.getMaxHttpResponseHeaderSize(), protocol.getMaxHttpResponseHeaderSize()),
                    () -> assertEquals(baseline.getMaxConnections(), protocol.getMaxConnections()),
                    () -> assertEquals(new Connector(baseline).getMaxPostSize(), connector.getMaxPostSize()),
                    () -> assertEquals(baseline.getMaxSwallowSize(), protocol.getMaxSwallowSize()));
        }
    }
}
