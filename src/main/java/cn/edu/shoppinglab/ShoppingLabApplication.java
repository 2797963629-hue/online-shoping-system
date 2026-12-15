package cn.edu.shoppinglab;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.scheduling.annotation.EnableScheduling;

@EnableScheduling
@SpringBootApplication
public class ShoppingLabApplication {
    public static void main(String[] args) {
        SpringApplication.run(ShoppingLabApplication.class, args);
    }
}
