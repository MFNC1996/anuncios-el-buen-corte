package cl.elbuencorte.cartelera;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Para que la cartelera vuelva a aparecer sola en la TV después de un corte
 * de luz (o cualquier reinicio) sin que alguien tenga que abrirla a mano con
 * el control remoto — el caso real reportado: si nadie está en el local
 * cuando se corta la luz, antes la pantalla se quedaba en el launcher de la
 * TV hasta que alguien pasara a abrir la app de nuevo.
 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
        Intent launch = new Intent(context, MainActivity.class);
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(launch);
    }
}
