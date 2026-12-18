package cn.edu.shoppinglab.operations;

import cn.edu.shoppinglab.common.security.SessionAccess;
import cn.edu.shoppinglab.product.CatalogCache;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CacheMetricsController {
    static final String PATH = "/api/admin/cache-metrics";
    private final SessionAccess access;
    private final CatalogCache cache;

    CacheMetricsController(SessionAccess access, CatalogCache cache) {
        this.access = access;
        this.cache = cache;
    }

    @GetMapping(PATH)
    public CatalogCache.Metrics metrics(HttpServletRequest request, HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
        access.requireRole(request, "admin");
        return cache.metrics();
    }
}
