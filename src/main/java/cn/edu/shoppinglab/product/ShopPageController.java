package cn.edu.shoppinglab.product;

import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.GetMapping;

@Controller
public class ShopPageController {
    @GetMapping({"/", "/shop"})
    public String catalog() {
        return "redirect:/shop.html";
    }
}
