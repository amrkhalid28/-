const cron = require('node-cron');
const webpush = require('web-push');
const pool = require('./database');

console.log('Notification scheduler initialized.');

/**
 * Sends a push notification to a user.
 * @param {string} subscriptionString The push subscription object as a string.
 * @param {object} payload The notification payload.
 */
async function sendNotification(subscriptionString, payload) {
    if (!subscriptionString) return;

    try {
        const subscription = JSON.parse(subscriptionString);
        await webpush.sendNotification(subscription, JSON.stringify(payload));
    } catch (error) {
        console.error('Error sending push notification:', error.message);
        // If subscription is no longer valid, you might want to remove it from the DB.
        if (error.statusCode === 410 || error.statusCode === 404) {
            console.log('Subscription has expired or is no longer valid. Consider removing it.');
            // Example: await pool.query('UPDATE users SET "pushSubscription" = NULL WHERE "pushSubscription" = $1', [subscriptionString]);
        }
    }
}

/**
 * Checks for due tasks and notifications and sends them.
 */
async function checkAndSendNotifications() {
    const now = new Date();
    console.log(`[${now.toISOString()}] Checking for notifications to send...`);

    try {
        // 1. Fetch due tasks that haven't had a notification sent yet
        const dueTasksResult = await pool.query(
            `SELECT t.*, u."pushSubscription" FROM tasks t
             JOIN users u ON t."userId" = u.id
             WHERE t.datetime <= NOW() AND t.completed = false AND t."notificationSent" = false AND u."pushSubscription" IS NOT NULL`
        );

        for (const task of dueTasksResult.rows) {
            const payload = {
                title: 'Task Reminder',
                body: task.text,
                icon: 'https://i.ibb.co/spk67RPK/image.png'
            };
            await sendNotification(task.pushSubscription, payload);
            // Mark the task notification as sent
            await pool.query('UPDATE tasks SET "notificationSent" = true WHERE id = $1', [task.id]);
            console.log(`Sent task notification for task ID: ${task.id}`);
        }

        // 2. Fetch due custom notifications that haven't been sent
        const dueRemindersResult = await pool.query(
            `SELECT n.*, u."pushSubscription" FROM notifications n
             JOIN users u ON n."userId" = u.id
             WHERE n.datetime <= NOW() AND n.sent = false AND u."pushSubscription" IS NOT NULL`
        );

        for (const reminder of dueRemindersResult.rows) {
            const payload = {
                title: 'Reminder',
                body: reminder.text,
                icon: 'https://i.ibb.co/spk67RPK/image.png'
            };
            await sendNotification(reminder.pushSubscription, payload);
            // Mark the reminder as sent
            await pool.query('UPDATE notifications SET sent = true WHERE id = $1', [reminder.id]);
            console.log(`Sent custom notification for reminder ID: ${reminder.id}`);
        }
    } catch (error) {
        console.error('Error in notification scheduler:', error);
    }
}

// Schedule the job to run every minute
cron.schedule('* * * * *', checkAndSendNotifications);