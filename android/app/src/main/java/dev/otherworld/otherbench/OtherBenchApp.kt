package dev.otherworld.otherbench

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager

class OtherBenchApp : Application() {
    override fun onCreate() {
        super.onCreate()
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannels(
            listOf(
                NotificationChannel(CHANNEL_APPROVALS, getString(R.string.channel_approvals), NotificationManager.IMPORTANCE_HIGH),
                NotificationChannel(CHANNEL_REPLIES, getString(R.string.channel_replies), NotificationManager.IMPORTANCE_DEFAULT),
                NotificationChannel(CHANNEL_SCHEDULED, getString(R.string.channel_scheduled), NotificationManager.IMPORTANCE_DEFAULT),
                NotificationChannel(CHANNEL_CONNECTION, getString(R.string.channel_connection), NotificationManager.IMPORTANCE_MIN).apply {
                    description = getString(R.string.channel_connection_about)
                    setShowBadge(false)
                },
            ),
        )
    }

    companion object {
        const val CHANNEL_APPROVALS = "approvals"
        const val CHANNEL_REPLIES = "replies"
        const val CHANNEL_SCHEDULED = "scheduled"
        const val CHANNEL_CONNECTION = "connection"
    }
}
