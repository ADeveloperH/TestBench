package com.testbench.signature;

import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.os.Build;
import java.io.File;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.security.MessageDigest;
import java.util.TreeSet;
import org.json.JSONArray;
import org.json.JSONObject;

/** Short-lived shell helper: reads the installed package's current signers only. */
public final class Main {
    public static void main(String[] args) {
        try {
            if (args.length != 3 || !args[0].matches("[A-Za-z_][A-Za-z0-9_]*(\\.[A-Za-z_][A-Za-z0-9_]*)*")) {
                throw new IllegalArgumentException("应用包名或查询参数无效");
            }
            // The VM has already loaded this DEX. Unlink early so a disconnected
            // desktop cannot leave a resident helper behind after startup.
            if (!new File(args[2]).delete()) {
                System.err.println("无法提前清理设备临时 helper，将由桌面端重试清理");
            }
            int userId = Integer.parseInt(args[1]);
            if (userId < 0) throw new IllegalArgumentException("Android 用户无效");
            PackageInfo info = query(args[0], userId);
            if (info == null) throw new IllegalStateException("应用未安装或对当前 Android 用户不可见");
            String[] fingerprints = fingerprints(currentSigners(info, Build.VERSION.SDK_INT));
            JSONObject result = new JSONObject();
            result.put("schemaVersion", 1);
            result.put("event", "completed");
            result.put("package", args[0]);
            result.put("userId", userId);
            result.put("sdk", Build.VERSION.SDK_INT);
            result.put("fingerprints", new JSONArray(fingerprints));
            System.out.println(result.toString());
        } catch (Throwable error) {
            while (error instanceof InvocationTargetException && error.getCause() != null) error = error.getCause();
            try {
                JSONObject result = new JSONObject();
                result.put("schemaVersion", 1);
                result.put("event", "fatal");
                result.put("error", error.getClass().getSimpleName() + ": " + String.valueOf(error.getMessage()));
                System.out.println(result.toString());
            } catch (Exception ignored) {
                System.err.println("签名证书读取失败：" + error);
            }
            System.exit(1);
        }
    }

    private static PackageInfo query(String packageName, int userId) throws Exception {
        Object pm = Class.forName("android.app.ActivityThread").getMethod("getPackageManager").invoke(null);
        Class<?> contract = Class.forName("android.content.pm.IPackageManager");
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        try {
            Method method = contract.getMethod("getPackageInfo", String.class, long.class, int.class);
            return (PackageInfo) method.invoke(pm, packageName, (long) flags, userId);
        } catch (NoSuchMethodException olderPlatform) {
            Method method = contract.getMethod("getPackageInfo", String.class, int.class, int.class);
            return (PackageInfo) method.invoke(pm, packageName, flags, userId);
        }
    }

    @SuppressWarnings("deprecation")
    static Signature[] currentSigners(PackageInfo info, int sdk) {
        if (sdk >= 28) {
            if (info.signingInfo == null) throw new IllegalStateException("系统未返回 SigningInfo");
            return info.signingInfo.getApkContentsSigners();
        }
        return info.signatures;
    }

    static String[] fingerprints(Signature[] signers) throws Exception {
        if (signers == null || signers.length == 0) throw new IllegalStateException("系统未返回当前签名证书");
        TreeSet<String> values = new TreeSet<String>();
        final char[] hex = "0123456789abcdef".toCharArray();
        for (Signature signer : signers) {
            if (signer == null) throw new IllegalStateException("当前签名证书为空");
            byte[] der = signer.toByteArray();
            if (der == null || der.length == 0) throw new IllegalStateException("当前签名证书内容为空");
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(der);
            char[] text = new char[digest.length * 2];
            for (int i = 0; i < digest.length; i++) {
                text[i * 2] = hex[(digest[i] & 0xff) >>> 4];
                text[i * 2 + 1] = hex[digest[i] & 15];
            }
            values.add(new String(text));
        }
        return values.toArray(new String[values.size()]);
    }
}
