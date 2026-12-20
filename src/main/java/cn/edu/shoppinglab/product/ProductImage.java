package cn.edu.shoppinglab.product;

import java.awt.Color;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.io.*;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;
import javax.imageio.ImageIO;
import javax.imageio.stream.MemoryCacheImageInputStream;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;

public record ProductImage(byte[] imageData) {
    private static final byte[] JPEG_EOI = HexFormat.of().parseHex("ffd9");
    private static final byte[] PNG_IEND = HexFormat.of().parseHex("0000000049454e44ae426082");

    public static ResponseEntity<byte[]> response(ProductImage image) {
        if (image == null || image.imageData == null) return ResponseEntity.notFound().build();
        return ResponseEntity.ok().contentType(MediaType.IMAGE_JPEG)
                .header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff").body(image.imageData);
    }

    // 空字符串表示移除。先检查真实格式和尺寸，再解码、缩放并重新编码，避免存储原文件的附加内容。
    public static byte[] decode(String data) throws IOException {
        if (data == null || data.isEmpty()) return null;
        if (data.length() > 2_796_228 || !(data.startsWith("data:image/jpeg;base64,")
                || data.startsWith("data:image/png;base64,"))) throw new IOException();
        byte[] raw = Base64.getDecoder().decode(data.substring(data.indexOf(',') + 1));
        if (raw.length > 2 * 1024 * 1024) throw new IOException();
        // ImageIO 可能容忍截断的图片，要求 JPEG 以 EOI、PNG 以完整 IEND 块结束。
        byte[] end = data.startsWith("data:image/png;") ? PNG_IEND : JPEG_EOI;
        if (raw.length < end.length || !Arrays.equals(raw, raw.length - end.length, raw.length, end, 0, end.length))
            throw new IOException();
        try (var stream = new MemoryCacheImageInputStream(new ByteArrayInputStream(raw))) {
            var readers = ImageIO.getImageReaders(stream);
            if (!readers.hasNext()) throw new IOException();
            var reader = readers.next();
            try {
                if (!reader.getFormatName().equalsIgnoreCase(data.substring(11, data.indexOf(';'))))
                    throw new IOException();
                reader.setInput(stream, true, true);
                int w = reader.getWidth(0), h = reader.getHeight(0);
                if (w < 1 || h < 1 || w > 4096 || h > 4096 || (long) w * h > 12_000_000)
                    throw new IOException();
                double scale = Math.min(1, 1600.0 / Math.max(w, h));
                var rgb = new BufferedImage(Math.max(1, (int) (w * scale)), Math.max(1, (int) (h * scale)),
                                            BufferedImage.TYPE_INT_RGB);
                var graphics = rgb.createGraphics();
                try {
                    graphics.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR);
                    graphics.drawImage(reader.read(0), 0, 0, rgb.getWidth(), rgb.getHeight(), Color.WHITE, null);
                } finally {
                    graphics.dispose();
                }
                var output = new ByteArrayOutputStream();
                ImageIO.write(rgb, "jpg", output);
                return output.toByteArray();
            } finally {
                reader.dispose();
            }
        }
    }
}
