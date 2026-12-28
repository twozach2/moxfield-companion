package companion.forgereplay;

import java.io.IOException;
import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.ProtectionDomain;
import java.util.HexFormat;
import java.util.List;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;
import jdk.internal.org.objectweb.asm.ClassReader;
import jdk.internal.org.objectweb.asm.ClassVisitor;
import jdk.internal.org.objectweb.asm.ClassWriter;
import jdk.internal.org.objectweb.asm.Label;
import jdk.internal.org.objectweb.asm.MethodVisitor;
import jdk.internal.org.objectweb.asm.Opcodes;

/** Serializes attack evaluation for seeded replays of the pinned Forge snapshot. */
public final class OrderedCombatAgent {
    private static final String ATTACKER = "forge/ai/AiAttackController";
    private static final String PATCH = "companion/forgereplay/OrderedCombatAgent";
    private static final String PIN = "8d090923f513cbedb4a7b228b769204cb5285df01620f530187047065593ae58";
    private static int batches;
    private static int canceled;
    private static final AtomicInteger expired = new AtomicInteger();

    private OrderedCombatAgent() {}

    public static void premain(String arguments, Instrumentation instrumentation) throws IOException, NoSuchAlgorithmException {
        try (var source = ClassLoader.getSystemResourceAsStream(ATTACKER + ".class")) {
            if (source == null || !PIN.equals(fingerprint(source.readAllBytes()))) {
                throw new IllegalStateException("ordered combat requires the pinned Forge AiAttackController");
            }
        }
        instrumentation.addTransformer(new ClassFileTransformer() {
            @Override public byte[] transform(ClassLoader loader, String name, Class<?> type,
                    ProtectionDomain domain, byte[] bytes) {
                return ATTACKER.equals(name) ? ordered(bytes) : null;
            }
        });
    }

    private static String fingerprint(byte[] bytes) throws NoSuchAlgorithmException {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    }

    private static byte[] ordered(byte[] bytes) {
        var reader = new ClassReader(bytes);
        var writer = new ClassWriter(reader, 0);
        reader.accept(new ClassVisitor(Opcodes.ASM7, writer) {
            @Override public MethodVisitor visitMethod(int access, String name, String descriptor,
                    String signature, String[] exceptions) {
                var method = super.visitMethod(access, name, descriptor, signature, exceptions);
                if (name.equals("declareAttackers") && descriptor.equals("(Lforge/game/combat/Combat;)I")) {
                    return new MethodVisitor(Opcodes.ASM7, method) {
                        @Override public void visitMethodInsn(int op, String owner, String target, String desc, boolean itf) {
                            if (op == Opcodes.INVOKEVIRTUAL && owner.equals("java/lang/Runtime")
                                    && target.equals("availableProcessors") && desc.equals("()I")) {
                                // Tasks update the same Combat under a lock. A FIFO one-worker pool
                                // preserves Forge's input order and inherited seeded RNG, not finish order.
                                super.visitInsn(Opcodes.POP);
                                super.visitInsn(Opcodes.ICONST_1);
                                return;
                            }
                            super.visitMethodInsn(op, owner, target, desc, itf);
                            if (op == Opcodes.INVOKEINTERFACE && owner.equals("java/util/concurrent/ExecutorService")
                                    && target.equals("invokeAll") && desc.equals("(Ljava/util/Collection;JLjava/util/concurrent/TimeUnit;)Ljava/util/List;")) {
                                super.visitInsn(Opcodes.DUP);
                                super.visitMethodInsn(Opcodes.INVOKESTATIC, PATCH, "recordBatch", "(Ljava/util/List;)V", false);
                            }
                        }
                    };
                }
                if (name.equals("lambda$withDeadline$21") && descriptor.equals("(JLjava/util/concurrent/Callable;)Ljava/lang/Integer;")) {
                    return new MethodVisitor(Opcodes.ASM7, method) {
                        private Label expiredHandler;
                        @Override public void visitTryCatchBlock(Label start, Label end, Label handler, String exception) {
                            if ("forge/util/AITimeoutTracker$Expired".equals(exception)) expiredHandler = handler;
                            super.visitTryCatchBlock(start, end, handler, exception);
                        }
                        // The handler frame is already emitted by the time the first instruction is visited.
                        private boolean recordExpiry;
                        @Override public void visitLabel(Label label) {
                            super.visitLabel(label);
                            if (label == expiredHandler) recordExpiry = true;
                        }
                        @Override public void visitVarInsn(int op, int local) {
                            if (recordExpiry) {
                                super.visitMethodInsn(Opcodes.INVOKESTATIC, PATCH, "recordExpiry", "()V", false);
                                recordExpiry = false;
                            }
                            super.visitVarInsn(op, local);
                        }
                    };
                }
                return method;
            }
        }, 0);
        return writer.toByteArray();
    }

    public static void recordBatch(List<? extends Future<?>> tasks) {
        batches++;
        for (var task : tasks) if (task.isCancelled()) canceled++;
    }

    public static void recordExpiry() { expired.incrementAndGet(); }

    public record Audit(int batches, int canceled, int expired) {}

    public static Audit audit() { return new Audit(batches, canceled, expired.get()); }
}
