package cn.edu.shoppinglab.address;

import cn.edu.shoppinglab.events.ChangeEvents;
import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.common.security.SessionAccess;
import cn.edu.shoppinglab.common.validation.InputValidator;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/me")
public class AddressController {
    private final ChangeEvents changes;
    private final SessionAccess access;
    private final AddressMapper addressMapper;

    public AddressController(SessionAccess access,
                             AddressMapper addressMapper, ChangeEvents changes) {
        this.changes = changes;
        this.access = access;
        this.addressMapper = addressMapper;
    }

    @ModelAttribute
    public void noCache(HttpServletResponse response) { response.setHeader("Cache-Control", "no-store"); }

    public record Delivery(String recipient, String phone, String location, Long revision) {}

    @GetMapping("/addresses")
    public List<AddressMapper.Address> addresses(HttpServletRequest request) {
        return addressMapper.addresses(access.customer(request));
    }

    @PostMapping(value="/addresses", consumes="application/json")
    @ResponseStatus(HttpStatus.CREATED)
    public void create(HttpServletRequest request, @RequestBody Delivery input) {
        save(access.customer(request), null, input);
    }

    @PutMapping(value="/addresses/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void edit(HttpServletRequest request, @PathVariable("id") long id, @RequestBody Delivery input) {
        save(access.customer(request), id, input);
    }

    private void save(long user, Long id, Delivery input) {
        String name = InputValidator.name(input.recipient(), 50);
        String phone = input.phone() == null ? "" : input.phone().strip();
        if (!phone.matches("[+]?[0-9]{7,20}"))
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请填写 7 至 20 位联系电话，可带国际区号。");
        String location = InputValidator.name(input.location(), 250);
        if (id == null) addressMapper.addAddress(user, name, phone, location);
        else if (input.revision() == null || addressMapper.editAddress(user,id,input.revision(),name,phone,location) != 1)
            throw stale();
        changes.profile(user);
    }

    @DeleteMapping("/addresses/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void delete(HttpServletRequest request, @PathVariable("id") long id, @RequestParam("revision") long revision) {
        long user = access.customer(request);
        if (addressMapper.deleteAddress(user, id, revision) != 1) throw stale();
        changes.profile(user);
    }

    private BusinessException stale() {
        return new BusinessException(HttpStatus.CONFLICT, "记录已变更或不存在，请刷新页面后重试。");
    }
}
