package dev.otherworld.otherbench.notify

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Starts the notification connection again after the phone restarts or the app is updated. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            runCatching { NotifyService.sync(context) }
        }
    }
}
