import java.lang.reflect.Method;
import java.util.concurrent.Executor;

/** Asks for close transitions again and again, as the home screen does with its own task fragments. Runs as shell. */
public class Noise {
  public static void main(String[] args) throws Exception {
    long gap = Long.parseLong(args[0]);
    long until = System.currentTimeMillis() + Long.parseLong(args[1]);
    Class<?> organizer = Class.forName("android.window.TaskFragmentOrganizer");
    Class<?> transaction = Class.forName("android.window.WindowContainerTransaction");
    Executor here = Runnable::run;
    Object mine = organizer.getConstructor(Executor.class).newInstance(here);
    organizer.getMethod("registerOrganizer").invoke(mine);
    Method apply = organizer.getMethod("applyTransaction", transaction, int.class, boolean.class);
    int asked = 0;
    while (System.currentTimeMillis() < until) {
      apply.invoke(mine, transaction.getConstructor().newInstance(), 2, false);
      asked++;
      Thread.sleep(gap);
    }
    System.out.println("asked " + asked);
    System.exit(0);
  }
}
