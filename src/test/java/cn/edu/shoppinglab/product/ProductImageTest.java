package cn.edu.shoppinglab.product;

import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.Arrays;
import java.util.Base64;
import javax.imageio.ImageIO;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.http.MediaType;

import static org.junit.jupiter.api.Assertions.*;

class ProductImageTest {
    private static byte[] image(String format, int width, int height) throws IOException {
        var buffer = new ByteArrayOutputStream();
        assertTrue(ImageIO.write(new BufferedImage(width, height, BufferedImage.TYPE_BYTE_GRAY), format, buffer));
        return buffer.toByteArray();
    }

    private static String url(String format, byte[] bytes) {
        return "data:image/" + format + ";base64," + Base64.getEncoder().encodeToString(bytes);
    }

    @ParameterizedTest
    @ValueSource(strings = {"jpeg", "png"})
    void rejectsMissingEndMarkerEvenIfThePixelsCanBeRead(String format) throws IOException {
        byte[] bytes = image(format, 16, 16);
        int endSize = format.equals("jpeg") ? 2 : 12;
        String truncated = url(format, Arrays.copyOf(bytes, bytes.length - endSize));
        assertThrows(IOException.class, () -> ProductImage.decode(truncated));
    }

    @ParameterizedTest
    @ValueSource(strings = {"jpeg", "png"})
    void validPictureIsScaledAndServedAsJpeg(String format) throws IOException {
        byte[] jpeg = ProductImage.decode(url(format, image(format, 4096, 256)));
        assertEquals(0xff, jpeg[0] & 0xff);
        assertEquals(0xd8, jpeg[1] & 0xff);
        var decoded = ImageIO.read(new ByteArrayInputStream(jpeg));
        assertEquals(1600, decoded.getWidth());
        assertEquals(100, decoded.getHeight());
        var response = ProductImage.response(new ProductImage(jpeg));
        assertEquals(MediaType.IMAGE_JPEG, response.getHeaders().getContentType());
        assertEquals("nosniff", response.getHeaders().getFirst("X-Content-Type-Options"));
        assertEquals("no-store", response.getHeaders().getCacheControl());
        assertSame(jpeg, response.getBody());
    }

    @Test
    void enforcesTypeBytesAndDimensionsBeforeSaving() throws IOException {
        var png = image("png", 8, 8);
        var oversized = Arrays.copyOf(png, 2 * 1024 * 1024 + 1);
        System.arraycopy(png, png.length - 12, oversized, oversized.length - 12, 12);
        var tooWide = image("png", 4097, 1);
        var tooManyPixels = image("png", 4000, 3001);
        assertThrows(IOException.class, () -> ProductImage.decode(url("jpeg", png)));
        assertThrows(IOException.class, () -> ProductImage.decode(url("gif", png)));
        assertThrows(IOException.class, () -> ProductImage.decode(url("png", oversized)));
        assertThrows(IOException.class, () -> ProductImage.decode(url("png", tooWide)));
        assertThrows(IOException.class, () -> ProductImage.decode(url("png", tooManyPixels)));
    }

    @Test
    void omittedAndRemovedImagesRetainLegacySemantics() throws IOException {
        assertNull(ProductImage.decode(null));
        assertNull(ProductImage.decode(""));
        assertEquals(404, ProductImage.response(null).getStatusCode().value());
        assertEquals(404, ProductImage.response(new ProductImage(null)).getStatusCode().value());
    }
}
