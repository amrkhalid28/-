const express = require('express');
const session = require('express-session');
require('dotenv').config(); // Load environment variables from .env file
const http = require('http');
const bcrypt = require('bcryptjs');
const path = require('path');
const pool = require('./database.js');
const ExcelJS = require('exceljs');
const multer = require('multer');
const fs = require('fs');
const crypto = require('crypto');
const webpush = require('web-push');
const nodemailer = require('nodemailer');

require('./scheduler/notificationScheduler.js'); // Initialize the notification scheduler

const app = express();
const server = http.createServer(app); // Create HTTP server from Express app
const { Server } = require("socket.io");
const io = new Server(server); // Attach socket.io to the server
const PORT = process.env.PORT || 3000;

// --- Multer Setup for File Uploads ---
const publicPath = path.join(__dirname, 'public');
const uploadDir = path.join(publicPath, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true }); // Ensure upload directory exists

const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, uniqueSuffix + '-' + file.originalname.replace(/\s/g, '_'));
    }
});
const upload = multer({ storage: storage });

// --- Nodemailer Setup ---
// Use environment variables for email credentials
const transporter = nodemailer.createTransport({
    host: process.env.EMAIL_HOST,
    port: process.env.EMAIL_PORT,
    secure: process.env.EMAIL_PORT == 465, // true for 465, false for other ports
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
    },
});


// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(publicPath)); // Serve all static files from the 'public' directory

app.use(session({
    secret: process.env.SESSION_SECRET || 'your-default-secret-key', // Use environment variable
    resave: false,
    saveUninitialized: false,
    cookie: { 
        secure: process.env.NODE_ENV === 'production', // Use secure cookies in production
        httpOnly: true 
    } 
}));

// Authorization Middleware
const authorize = (roles) => {
    return (req, res, next) => {
        if (req.session.user && roles.includes(req.session.user.role)) {
            return next();
        }
        return res.status(403).send('Access Denied');
    };
};

// --- API Routes ---

// Register a new user
app.post('/api/register', async (req, res) => {
    const { name, email, password, role } = req.body;
    // Default role to 'employee' if not provided
    const userRole = role || 'employee'; 

    if (!name || !email || !password) {
        return res.status(400).json({ message: "Name, email, and password are required." });
    }

    try {
        const hashedPassword = await bcrypt.hash(password, 10);
        const sql = 'INSERT INTO users (name, email, password, role) VALUES ($1, $2, $3, $4) RETURNING id, name, role';
        const result = await pool.query(sql, [name, email, hashedPassword, userRole]);
        
        // Log the user in immediately after registration
        req.session.user = { id: result.rows[0].id, name: result.rows[0].name, role: result.rows[0].role };

        // Send a welcome email (new addition)
        const mailOptions = {
            from: '"DAAD Manager" <no-reply@daadmanager.com>',
            to: email,
            subject: 'Welcome to DAAD Manager!',
            text: `Hello ${name},\n\n` +
                  `Welcome to DAAD Manager! Your account has been successfully created.\n\n` +
                  `You can now log in to manage your clients and tasks.\n\n` +
                  `Best regards,\n` +
                  `The DAAD Manager Team`
        };

        transporter.sendMail(mailOptions, (error, info) => {
            if (error) { console.error('Error sending welcome email:', error); } else { console.log('Welcome email sent: %s', info.messageId); }
        });
        res.status(201).json({ message: 'Registration successful' });
    } catch (err) {
        if (err.code === '23505') { // Unique violation error code for PostgreSQL
            res.status(409).json({ message: 'Email is already in use.' });
        } else {
            res.status(500).json({ message: 'An error occurred during registration.' });
        }
    }
});

// Login
app.post('/api/login', async (req, res) => {
    const { email, password } = req.body;
    const sql = "SELECT * FROM users WHERE email = $1";
    try {
        const result = await pool.query(sql, [email]);
        const user = result.rows[0];
        if (!user) {
            return res.status(400).json({ "message": "Invalid credentials" });
        }
        const isMatch = await bcrypt.compare(password, user.password);
        if (isMatch) {
            req.session.user = { id: user.id, name: user.name, role: user.role };
            res.json({ "message": "success", "role": user.role });
        } else {
            res.status(400).json({ "message": "Invalid credentials" });
        }
    } catch (err) {
        res.status(500).json({ "error": "Server error" });
    }
});

// Logout
app.post('/api/logout', (req, res) => {
    req.session.destroy(() => {}); // Use callback to avoid race conditions
    res.redirect('/auth/login.html'); // Redirect to the new path
});

// Forgot Password
app.post('/api/forgot-password', async (req, res) => {
    const { email } = req.body;
    try {
        const userResult = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
        const user = userResult.rows[0];
        if (!user) {
            // Don't reveal that the user doesn't exist for security reasons
            return res.json({ message: 'If an account with that email exists, a reset link has been sent.' });
        }

        const token = crypto.randomBytes(20).toString('hex');
        const expires = Date.now() + 3600000; // 1 hour

        await pool.query('UPDATE users SET "resetPasswordToken" = $1, "resetPasswordExpires" = $2 WHERE id = $3', [token, expires, user.id]);

        const resetLink = `http://${req.headers.host}/auth/resetPassword.html?token=${token}`;

        const mailOptions = {
            from: '"DAAD Manager" <no-reply@daadmanager.com>',
            to: user.email,
            subject: 'Password Reset Request',
            text: `You are receiving this because you (or someone else) have requested the reset of the password for your account.\n\n` +
                  `Please click on the following link, or paste this into your browser to complete the process:\n\n` +
                  `${resetLink}\n\n` +
                  `If you did not request this, please ignore this email and your password will remain unchanged.\n`
        };

        // In a real app, you'd await this. For testing, we log it.
        transporter.sendMail(mailOptions, (error, info) => {
            if (error) {
                console.error('Error sending email:', error);
                // Still send a success response to the user
            } else {
                console.log('Email sent: %s', info.messageId);
                console.log('Preview URL: %s', nodemailer.getTestMessageUrl(info)); // URL to view the sent email on Ethereal
            }
        });

        res.json({ message: 'If an account with that email exists, a reset link has been sent.' });

    } catch (err) {
        res.status(500).json({ error: 'Server error' });
    }
});

// Reset Password
app.post('/api/reset-password', async (req, res) => {
    const { token, password } = req.body;
    try {
        const userResult = await pool.query('SELECT * FROM users WHERE "resetPasswordToken" = $1 AND "resetPasswordExpires" > $2', [token, Date.now()]);
        const user = userResult.rows[0];

        if (!user) {
            return res.status(400).json({ message: 'Password reset token is invalid or has expired.' });
        }

        const hashedPassword = await bcrypt.hash(password, 10);
        await pool.query('UPDATE users SET password = $1, "resetPasswordToken" = NULL, "resetPasswordExpires" = NULL WHERE id = $2', [hashedPassword, user.id]);
        res.json({ message: 'Password has been reset successfully.' });
    } catch (err) {
        res.status(500).json({ error: 'Server error' });
    }
});

// Get current user session
app.get('/api/user', (req, res) => {
    if (req.session.user) {
        res.json(req.session.user);
    } else {
        res.status(401).json({ error: 'Not authenticated' });
    }
});

// Get/Set user settings
app.get('/api/user/settings', authorize(['admin', 'employee', 'viewer']), async (req, res) => {
    const userId = req.session.user.id;
    try {
        const result = await pool.query('SELECT language FROM users WHERE id = $1', [userId]);
        const row = result.rows[0];
        if (!row) return res.status(404).json({ error: 'User not found.' });
        res.json({ language: row.language || 'en' });
    } catch (err) {
        res.status(500).json({ error: 'Could not retrieve settings.' });
    }
});

app.post('/api/user/settings', authorize(['admin', 'employee', 'viewer']), async (req, res) => {
    const userId = req.session.user.id;
    const { language } = req.body;
    if (!language) return res.status(400).json({ error: 'Language field is required.' });

    try {
        await pool.query('UPDATE users SET language = $1 WHERE id = $2', [language, userId]);
        res.json({ message: 'Settings updated.' });
    } catch (err) {
        res.status(500).json({ error: 'Could not save settings.' });
    }
});

// --- Page Routes ---
// Explicitly handle the root path for authentication first
app.get('/', (req, res) => {
    if (!req.session.user) {
        return res.redirect('/auth/login.html');
    }
    res.sendFile(path.join(publicPath, 'index.html'));
});

// Get all employees (for admin)
app.get('/api/employees', authorize(['admin']), async (req, res) => {
    try {
        const { rows } = await pool.query("SELECT id, name FROM users WHERE role = 'employee'");
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get all users (for admin dashboard)
app.get('/api/all-users', authorize(['admin']), async (req, res) => {
    try {
        const { rows } = await pool.query("SELECT id, name, email, role, language FROM users ORDER BY role, name");
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- Clients API ---
app.get('/api/clients', authorize(['admin', 'employee', 'viewer']), async (req, res) => {
    const userId = req.session.user.id;
    // Employees see only their clients, admin sees all
    const sql = req.session.user.role === 'admin' 
        ? `SELECT * FROM clients ORDER BY "engagementScore" DESC`
        : `SELECT * FROM clients WHERE "userId" = $1 ORDER BY "engagementScore" DESC`;
    const params = req.session.user.role === 'admin' ? [] : [userId];

    try {
        const { rows } = await pool.query(sql, params);
        // Parse JSON fields
        rows.forEach(row => {
            row.interactions = JSON.parse(row.interactions || '[]');
            row.tags = JSON.parse(row.tags || '[]');
            row.notificationsSent = JSON.parse(row.notificationsSent || '{}');
        });
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/clients', authorize(['admin', 'employee']), async (req, res) => {
    const { name, phone, category, status, tags, contactTimes, meeting, notes } = req.body;
    const userId = req.session.user.id;
    const sql = `INSERT INTO clients ("userId", name, phone, category, status, tags, "contactTimes", meeting, notes, "engagementScore", interactions, "notificationsSent") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, '[]', '{}') RETURNING *`;
    try {
        const { rows } = await pool.query(sql, [userId, name, phone, category, status, JSON.stringify(tags), contactTimes, meeting, notes]);
        const newClient = rows[0];
        // Parse JSON fields before sending back
        newClient.interactions = JSON.parse(newClient.interactions || '[]');
        newClient.tags = JSON.parse(newClient.tags || '[]');
        newClient.notificationsSent = JSON.parse(newClient.notificationsSent || '{}');

        // Broadcast the new client to all connected users
        io.emit('client_updated', { action: 'create', data: newClient });
        res.status(201).json(newClient);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/clients/:id', authorize(['admin', 'employee']), async (req, res) => {
    const { id } = req.params;
    const body = req.body;
    const allowedFields = ['name', 'phone', 'category', 'status', 'tags', 'contactTimes', 'meeting', 'notes', 'engagementScore', 'interactions', 'notificationsSent'];

    // Dynamically build the update query
    const fields = [];
    const params = [];
    let paramIndex = 1;

    // Filter to only include allowed fields
    for (const key of allowedFields) {
        if (Object.prototype.hasOwnProperty.call(body, key)) { // Check if the field is in the request body
            const value = (key === 'tags' || key === 'interactions' || key === 'notificationsSent') ? JSON.stringify(body[key]) : body[key];
            fields.push(`"${key}" = $${paramIndex++}`);
            params.push(value);
        }
    }


    if (fields.length === 0) {
        return res.status(400).json({ error: "No fields to update." });
    }

    params.push(id);
    const sql = `UPDATE clients SET ${fields.join(', ')} WHERE id = $${paramIndex}`;
    try {
        await pool.query(sql, params);
        // Fetch the updated client to broadcast
        const updatedClientResult = await pool.query('SELECT * FROM clients WHERE id = $1', [id]);
        const updatedClient = updatedClientResult.rows[0];
        updatedClient.interactions = JSON.parse(updatedClient.interactions || '[]');
        updatedClient.tags = JSON.parse(updatedClient.tags || '[]');
        // Broadcast the update
        io.emit('client_updated', { action: 'update', data: updatedClient });
        res.json({ message: 'Client updated', data: updatedClient });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/clients/:id', authorize(['admin', 'employee']), async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM clients WHERE id = $1', [id]);
        // Broadcast the deletion
        io.emit('client_updated', { action: 'delete', data: { id: parseInt(id) } });
        res.json({ message: 'Client deleted' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- Client Files API ---
app.get('/api/clients/:id/files', authorize(['admin', 'employee', 'viewer']), async (req, res) => {
    const { id } = req.params;
    try {
        const { rows } = await pool.query('SELECT * FROM client_files WHERE "clientId" = $1 ORDER BY "uploadedAt" DESC', [id]);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/clients/:id/files', authorize(['admin', 'employee']), upload.single('file'), async (req, res) => {
    const { id: clientId } = req.params;
    const { originalname, filename, path: filePath, mimetype, size } = req.file;

    const sql = `INSERT INTO client_files ("clientId", "originalName", "storedName", "filePath", "fileType", "fileSize") VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`;
    try {
        const { rows } = await pool.query(sql, [clientId, originalname, filename, filePath, mimetype, size]);
        res.status(201).json(rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/files/:fileId', authorize(['admin', 'employee']), async (req, res) => {
    const { fileId } = req.params;
    const client = await pool.connect();
    try {
        await client.query('BEGIN'); // Start transaction

        const fileResult = await client.query('SELECT "filePath" FROM client_files WHERE id = $1 FOR UPDATE', [fileId]);
        if (fileResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'File not found' });
        }

        const filePath = fileResult.rows[0].filePath;
        await client.query('DELETE FROM client_files WHERE id = $1', [fileId]); // Delete DB record
        fs.unlinkSync(filePath); // Delete physical file

        await client.query('COMMIT'); // Commit transaction
        res.json({ message: 'File deleted successfully' });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: 'Failed to delete file. ' + err.message });
    } finally {
        client.release();
    }
});

// --- Tasks API ---
app.get('/api/tasks', authorize(['admin', 'employee', 'viewer']), async (req, res) => {
    const userId = req.session.user.id;
    const sql = req.session.user.role === 'admin'
        ? `SELECT * FROM tasks ORDER BY datetime DESC`
        : `SELECT * FROM tasks WHERE "userId" = $1 ORDER BY datetime DESC`;
    const params = req.session.user.role === 'admin' ? [] : [userId];
    try {
        const { rows } = await pool.query(sql, params);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/tasks', authorize(['admin', 'employee']), async (req, res) => {
    const { text, datetime, clientId, clientName } = req.body;
    const userId = req.session.user.id;
    const sql = `INSERT INTO tasks ("userId", text, datetime, "clientId", "clientName", completed, "notificationSent") VALUES ($1, $2, $3, $4, $5, false, false) RETURNING id`;
    try {
        const result = await pool.query(sql, [userId, text, datetime, clientId, clientName]);
        res.json({ message: 'Task added', id: result.rows[0].id });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/tasks/:id', authorize(['admin', 'employee']), async (req, res) => {
    const { id } = req.params;
    const { completed, notificationSent } = req.body;
    // Build query dynamically based on what is being updated
    let updates = [];
    let params = [];
    let paramIndex = 1;
    if (completed !== undefined) {
        updates.push(`completed = $${paramIndex++}`);
        params.push(completed);
    }
    if (notificationSent !== undefined) {
        updates.push(`"notificationSent" = $${paramIndex++}`);
        params.push(notificationSent);
    }
    if (updates.length === 0) {
        return res.status(400).json({ error: "No update fields provided" });
    }
    const sql = `UPDATE tasks SET ${updates.join(', ')} WHERE id = $${paramIndex++}`;
    params.push(id);
    try {
        await pool.query(sql, params);
        res.json({ message: 'Task updated' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/tasks/:id', authorize(['admin', 'employee']), async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM tasks WHERE id = $1', [id]);
        res.json({ message: 'Task deleted' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- Notifications API ---
app.get('/api/notifications', authorize(['admin', 'employee', 'viewer']), async (req, res) => {
    const userId = req.session.user.id;
    const sql = req.session.user.role === 'admin'
        ? `SELECT * FROM notifications ORDER BY datetime DESC`
        : `SELECT * FROM notifications WHERE "userId" = $1 ORDER BY datetime DESC`;
    const params = req.session.user.role === 'admin' ? [] : [userId];
    try {
        const { rows } = await pool.query(sql, params);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/notifications', authorize(['admin', 'employee']), async (req, res) => {
    const { text, datetime, clientId, clientName } = req.body;
    const userId = req.session.user.id;
    const sql = `INSERT INTO notifications ("userId", text, datetime, "clientId", "clientName", sent, type) VALUES ($1, $2, $3, $4, $5, false, 'custom') RETURNING id`;
    try {
        const result = await pool.query(sql, [userId, text, datetime, clientId, clientName]);
        res.json({ message: 'Notification added', id: result.rows[0].id });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/notifications/:id', authorize(['admin', 'employee']), async (req, res) => {
    const { id } = req.params;
    const { sent } = req.body;

    let updates = [];
    let params = [];
    let paramIndex = 1;
    if (sent !== undefined) {
        updates.push(`sent = $${paramIndex++}`);
        params.push(sent);
    }

    if (updates.length === 0) {
        return res.status(400).json({ error: "No update fields provided" });
    }
    const sql = `UPDATE notifications SET ${updates.join(', ')} WHERE id = $${paramIndex++}`;
    params.push(id);
    try {
        await pool.query(sql, params);
        res.json({ message: 'Notification updated' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/notifications/:id', authorize(['admin', 'employee']), async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM notifications WHERE id = $1', [id]);
        res.json({ message: 'Notification deleted' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- Push Notifications API ---

// Setup VAPID keys from environment variables
const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;

if (vapidPublicKey && vapidPrivateKey) {
    webpush.setVapidDetails('mailto:admin@example.com', vapidPublicKey, vapidPrivateKey);
}

// Endpoint to store the push subscription
app.post('/api/subscribe', authorize(['admin', 'employee', 'viewer']), async (req, res) => {
    const subscription = req.body;
    const userId = req.session.user.id;

    // Store the subscription in the user's record
    try {
        await pool.query('UPDATE users SET pushSubscription = $1 WHERE id = $2', [JSON.stringify(subscription), userId]);
        res.status(201).json({ message: 'Subscription saved.' });
    } catch (err) {
        console.error("Error saving push subscription:", err);
        res.status(500).json({ error: 'Could not save subscription.' });
    }
});

// --- Export API ---
app.get('/api/export/clients', authorize(['admin', 'employee']), async (req, res) => {
    const userId = req.session.user.id;
    const userRole = req.session.user.role;

    const sql = userRole === 'admin'
        ? `SELECT c.*, u.name as "employeeName" FROM clients c JOIN users u ON c."userId" = u.id ORDER BY u.name, c.name`
        : `SELECT *, '${req.session.user.name}' as "employeeName" FROM clients WHERE "userId" = $1 ORDER BY name`;
    const params = userRole === 'admin' ? [] : [userId];

    try {
        const { rows: clients } = await pool.query(sql, params);

        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Clients');

        const columns = [
            { header: 'Client Name', key: 'name', width: 25 },
            { header: 'Phone', key: 'phone', width: 20 },
            { header: 'Category', key: 'category', width: 20 },
            { header: 'Status', key: 'status', width: 15 },
            { header: 'Engagement Score', key: 'engagementScore', width: 15 },
            { header: 'Tags', key: 'tags', width: 30 },
        ];

        if (userRole === 'admin') {
            columns.unshift({ header: 'Employee', key: 'employeeName', width: 20 });
        }

        worksheet.columns = columns;

        // Add rows
        clients.forEach(client => {
            // Make sure to parse JSON fields before adding
            const tags = JSON.parse(client.tags || '[]').join(', ');
            worksheet.addRow({
                ...client,
                tags: tags
            });
        });

        res.setHeader(
            'Content-Type',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        );
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="clients_export_${new Date().toISOString().split('T')[0]}.xlsx"`
        );

        await workbook.xlsx.write(res);
        res.end();

    } catch (err) {
        console.error("Client export failed:", err);
        res.status(500).send("Could not generate the Excel file.");
    }
});

// Serve the main SPA file for root and other client-side routes
const spaRoutes = ['/dashboard', '/clients', '/tasks', '/analytics', '/notifications', '/settings', '/add-client', '/client-profile', '/admin'];
app.get(spaRoutes, (req, res) => {
    if (!req.session.user) {
        return res.redirect('/auth/login.html'); // Redirect to the new login page path
    }
    res.sendFile(path.join(publicPath, 'index.html')); // Serve the main app
});

// Redirect old root auth paths to the new /auth/ directory for safety
app.get(['/login.html', '/signup.html', '/forgot-password.html', '/reset-password.html'], (req, res) => {
    res.redirect(`/auth${req.path}`);
});

// Socket.IO connection handler
io.on('connection', (socket) => {
  console.log('A user connected with socket ID:', socket.id);
  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);
  });
});

app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
});