package cn.edu.shoppinglab.account;

import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.Optional;

import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;

import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
@Transactional(readOnly = true)
public class AccountService {
    private static final int HASH_ITERATIONS = 600_000;
    private static final SecureRandom RANDOM = new SecureRandom();
    private final AccountMapper mapper;

    public AccountService(AccountMapper mapper) {
        this.mapper = mapper;
    }

    public Optional<AccountMapper.Profile> authenticate(String login, String password) {
        String name = login == null ? "" : login.strip();
        if (name.isBlank() || name.length() > 64 ||
                password == null || password.isEmpty() || password.length() > 1024) {
            return Optional.empty();
        }
        return mapper.credentials(name)
                .filter(account -> matches(password, account.passwordHash()))
                .flatMap(account -> mapper.profile(account.userId()));
    }

    @Transactional
    public AccountMapper.Profile register(String login, String password) {
        String name = login == null ? "" : login.strip();
        if (name.isBlank() || name.length() > 64 || name.chars().anyMatch(Character::isISOControl))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "登录名须为 1 至 64 位可显示字符。");
        if (password == null || password.isBlank() || password.length() < 8 || password.length() > 1024)
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "密码长度须为 8 至 1024 位且不能全为空白。");
        byte[] salt = new byte[16];
        RANDOM.nextBytes(salt);
        Base64.Encoder encoder = Base64.getEncoder();
        String hash = "pbkdf2_sha256$" + HASH_ITERATIONS + "$" + encoder.encodeToString(salt) + "$"
                + encoder.encodeToString(derive(password, salt, HASH_ITERATIONS));
        try {
            mapper.createCustomer(name, hash);
        } catch (DuplicateKeyException ex) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "登录名已被使用。");
        }
        var profile = mapper.createdProfile();
        mapper.grantCustomer(profile.userId());
        return profile;
    }

    private byte[] derive(String password, byte[] salt, int iterations) {
        var spec = new PBEKeySpec(password.toCharArray(), salt, iterations, 256);
        try {
            return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).getEncoded();
        } catch (GeneralSecurityException ex) {
            throw new IllegalStateException("PBKDF2 unavailable", ex);
        } finally {
            spec.clearPassword();
        }
    }

    private boolean matches(String password, String encoded) {
        String[] fields = encoded.split("\\$", -1);
        if (fields.length != 4 || !fields[0].equals("pbkdf2_sha256")) return false;
        try {
            int iterations = Integer.parseInt(fields[1]);
            byte[] salt = Base64.getDecoder().decode(fields[2]);
            byte[] expected = Base64.getDecoder().decode(fields[3]);
            if (iterations < 1 || iterations > 2000000 || expected.length != 32 || salt.length == 0) return false;
            return MessageDigest.isEqual(expected, derive(password, salt, iterations));
        } catch (IllegalArgumentException ex) {
            return false;
        }
    }

    // 单条主键查询无需单独开启事务，调用方已有事务时仍参与其提交和回滚。
    @Transactional(readOnly = true, propagation = Propagation.SUPPORTS)
    public Optional<AccountMapper.Profile> profile(long userId) {
        return mapper.profile(userId);
    }
}
