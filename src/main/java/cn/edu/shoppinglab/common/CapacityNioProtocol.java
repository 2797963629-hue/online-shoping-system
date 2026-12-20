package cn.edu.shoppinglab.common;

import org.apache.coyote.http11.Http11NioProtocol;

/** Tomcat 按类名实例化。每个在用响应分别按此容量分配字节缓冲和字符缓冲。 */
public final class CapacityNioProtocol extends Http11NioProtocol {
    @Override
    public int getDesiredBufferSize() {
        return 2048;
    }
}
