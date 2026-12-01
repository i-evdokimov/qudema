require('dotenv').config();
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    throw new Error('JWT_SECRET is not configured');
}
const FRONTEND_URL = (
    process.env.FRONTEND_URL ||
    'http://localhost:5173'
).replace(/\/$/, '');
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const TelegramBot = require('node-telegram-bot-api');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const BotConstructor = TelegramBot.default || TelegramBot;

const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
    }
});

const MAIL_FROM = process.env.MAIL_FROM || process.env.SMTP_USER;
if (!process.env.SMTP_USER || !process.env.SMTP_PASS || !MAIL_FROM) {
    console.warn('⚠️ SMTP credentials are not fully configured. Password reset emails may fail.');
}

// express
const app = express();
app.use(cors({
    origin: FRONTEND_URL,
    credentials: false
}));
app.use(express.json({ limit: '1mb' }));

// multer
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir);
}

app.use('/uploads', express.static(uploadsDir));

const MAX_UPLOAD_FILES = 10;
const MAX_UPLOAD_FILE_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_UPLOAD_BYTES = 300 * 1024 * 1024;
// Allows room for multipart form fields and boundaries above the 300 MB file total.
const MAX_MULTIPART_REQUEST_BYTES = 320 * 1024 * 1024;

function getSafeOriginalFileName(originalName) {
    const decoded = Buffer.from(String(originalName || ''), 'latin1').toString('utf8');
    const baseName = path.basename(decoded.replace(/\\/g, '/'));
    const cleaned = baseName.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    return (cleaned || 'file').slice(0, 255);
}

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadsDir),
    filename: (req, file, cb) => {
        const originalName = getSafeOriginalFileName(file.originalname);
        const extension = path.extname(originalName).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 16);
        cb(null, `${crypto.randomUUID()}${extension}`);
    }
});

const upload = multer({
    storage,
    limits: {
        fileSize: MAX_UPLOAD_FILE_BYTES,
        files: MAX_UPLOAD_FILES,
        fieldSize: 1024 * 1024
    }
});

function getRequestUploadedFiles(req) {
    if (!req.files || Array.isArray(req.files)) return Array.isArray(req.files) ? req.files : [];
    return [
        ...(Array.isArray(req.files.files) ? req.files.files : []),
        ...(Array.isArray(req.files.file) ? req.files.file : [])
    ];
}

async function removeUploadedFiles(files = []) {
    await Promise.all((files || []).map(async (file) => {
        if (!file?.path) return;
        try {
            await fs.promises.unlink(file.path);
        } catch (err) {
            if (err.code !== 'ENOENT') {
                console.error('Не удалось удалить временный загруженный файл:', err.message);
            }
        }
    }));
}

function getUploadUrl(file) {
    return file ? `/uploads/${file.filename}` : null;
}

function getSafeUploadPath(fileUrl) {
    if (typeof fileUrl !== 'string' || !fileUrl.startsWith('/uploads/')) return null;
    const fileName = path.basename(fileUrl.slice('/uploads/'.length));
    if (!fileName || fileName === '.' || fileName === '..') return null;
    const resolved = path.resolve(uploadsDir, fileName);
    return resolved.startsWith(`${path.resolve(uploadsDir)}${path.sep}`) ? resolved : null;
}

async function removeStoredUpload(fileUrl) {
    const fullPath = getSafeUploadPath(fileUrl);
    if (!fullPath) return;
    try {
        await fs.promises.unlink(fullPath);
    } catch (err) {
        if (err.code !== 'ENOENT') {
            console.error('Не удалось удалить файл вложения:', err.message);
        }
    }
}

// Accepts the new `files` field and the old single `file` field for compatibility.
// Total file bytes are checked after parsing; Nginx separately caps the whole request.
const handleMultipleUpload = (req, res, next) => {
    const contentLength = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_MULTIPART_REQUEST_BYTES) {
        return res.status(413).json({
            error: 'Размер запроса превышает 320 МБ. Уменьшите размер или количество файлов.'
        });
    }

    upload.fields([
        { name: 'files', maxCount: MAX_UPLOAD_FILES },
        { name: 'file', maxCount: 1 }
    ])(req, res, async (err) => {
        const files = getRequestUploadedFiles(req);

        if (err) {
            await removeUploadedFiles(files);
            if (err instanceof multer.MulterError) {
                if (err.code === 'LIMIT_FILE_SIZE') {
                    return res.status(413).json({
                        error: 'Один файл превышает максимальный размер 100 МБ.'
                    });
                }
                if (err.code === 'LIMIT_FILE_COUNT') {
                    return res.status(400).json({
                        error: 'Можно прикрепить не более 10 файлов за одну отправку.'
                    });
                }
                return res.status(400).json({
                    error: `Не удалось загрузить файлы: ${err.message}`
                });
            }

            console.error('Ошибка загрузки файлов:', err);
            return res.status(400).json({ error: 'Не удалось обработать загруженные файлы.' });
        }

        if (files.length > MAX_UPLOAD_FILES) {
            await removeUploadedFiles(files);
            return res.status(400).json({
                error: 'Можно прикрепить не более 10 файлов за одну отправку.'
            });
        }

        const totalBytes = files.reduce((sum, file) => sum + Number(file.size || 0), 0);
        if (totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
            await removeUploadedFiles(files);
            return res.status(413).json({
                error: 'Общий размер файлов превышает 300 МБ.'
            });
        }

        req.uploadedFiles = files;
        next();
    });
};

const authRateState = new Map();

const rateLimit = (name, windowMs, maxRequests) => {
    return (req, res, next) => {
        const key = `${name}:${req.ip}`;
        const now = Date.now();

        const current = authRateState.get(key);

        if (
            !current ||
            now - current.startedAt >= windowMs
        ) {
            authRateState.set(key, {
                startedAt: now,
                count: 1
            });

            return next();
        }

        if (current.count >= maxRequests) {
            return res.status(429).json({
                error: 'Слишком много запросов. Попробуйте немного позже.'
            });
        }

        current.count += 1;

        next();
    };
};

// БД
const pool = new Pool({
    connectionString: process.env.DB_URL,
});

pool.on('error', (err) => {
    console.error('⚠️ Фоновая ошибка пула БД (но сервер работает дальше):', err.message);
});

// Возвращает связанных родителей для набора учеников без повторов.
async function getParentsForStudents(studentIds = []) {
    const ids = [...new Set((studentIds || []).map(Number).filter(id => Number.isInteger(id) && id > 0))];
    if (ids.length === 0) return [];

    const result = await pool.query(`
        SELECT
            p.id,
            p.telegram_id,
            p.email,
            p.first_name,
            string_agg(DISTINCT child.first_name, ', ' ORDER BY child.first_name) AS child_names
        FROM parent_child pc
        JOIN users p ON p.id = pc.parent_id AND p.role = 'parent'
        JOIN users child ON child.id = pc.child_id AND child.role = 'student'
        WHERE pc.child_id = ANY($1::integer[])
        GROUP BY p.id, p.telegram_id, p.email, p.first_name
        ORDER BY p.id
    `, [ids]);

    return result.rows;
}

pool.connect()
    .then(client => {
        console.log('✅ База данных PostgreSQL подключена!');
        client.release();
    })
    .catch(err => console.error('❌ Ошибка подключения к БД:', err));

// БОТ
const botPollingEnabled =
    process.env.NODE_ENV !== 'test' &&
    process.env.BOT_POLLING !== 'false';

const bot = new BotConstructor(
    process.env.BOT_TOKEN,
    { polling: botPollingEnabled }
);

bot.on('polling_error', (error) => {
    console.error('❌ TELEGRAM POLLING ERROR:', error.message);
});

// Отправляем уведомление во все доступные каналы независимо друг от друга.
// Ошибка Telegram не отменяет отправку email и наоборот.
async function sendUserNotification(user, { subject, text, telegramOptions } = {}) {
    const tasks = [];

    if (user?.telegram_id) {
        tasks.push({
            channel: 'telegram',
            run: () => bot.sendMessage(user.telegram_id, text, telegramOptions || {})
        });
    }

    if (user?.email && process.env.SMTP_USER && process.env.SMTP_PASS && MAIL_FROM) {
        tasks.push({
            channel: 'email',
            run: () => transporter.sendMail({
                from: MAIL_FROM,
                to: user.email,
                subject: subject || 'Уведомление QUDEMA',
                text
            })
        });
    }

    if (tasks.length === 0) {
        console.warn(`Для пользователя ${user?.id || user?.email || 'unknown'} нет доступного канала уведомления.`);
        return 'unavailable';
    }

    const results = await Promise.allSettled(tasks.map(task => task.run()));
    const sentChannels = [];

    results.forEach((result, index) => {
        const channel = tasks[index].channel;
        if (result.status === 'fulfilled') {
            sentChannels.push(channel);
        } else {
            console.error(
                `Не удалось отправить ${channel}-уведомление пользователю ${user.id || user.email || ''}:`,
                result.reason?.message || result.reason
            );
        }
    });

    return sentChannels.length > 0 ? sentChannels.join('+') : 'failed';
}

// меню бота
const getMainMenu = (lives) => {
    return {
        reply_markup: {
            inline_keyboard: [
                [{ text: '🌐 Получить код для входа на сайт', callback_data: 'site_login' }],
                [{ text: '🎥 Ссылка на занятие', callback_data: 'get_link' }],
                [{ text: `❤️ Мои жизни: ${lives}/4`, callback_data: 'check_lives' }]
            ]
        }
    };
};

// /start
bot.onText(/\/start/, async (msg) => {
    const chatId = msg.chat.id;
    const username = msg.chat.username || '';
    const firstName = msg.chat.first_name || 'Ученик';

    try {
        const userCheck = await pool.query('SELECT * FROM users WHERE telegram_id = $1', [chatId]);
        let user;

        if (userCheck.rows.length === 0) {
            const insertRes = await pool.query(
                'INSERT INTO users (telegram_id, username, first_name, role, lives) VALUES ($1, $2, $3, $4, $5) RETURNING *',
                [chatId, username, firstName, 'none', 4]
            );
            user = insertRes.rows[0];
            bot.sendMessage(chatId, `🎉 Привет, ${firstName}! Ты успешно зарегистрирован в системе QUDEMA.`);
        } else {
            user = userCheck.rows[0];
            bot.sendMessage(chatId, `С возвращением, ${firstName}!`);
        }

        if (user.role === 'none') {
            bot.sendMessage(chatId, `Здравствуйте, ${user.first_name}! Выберите ваш статус в системе QUDEMA:`, {
                reply_markup: {
                    inline_keyboard: [
                        [{ text: '👨‍🎓 Я ученик', callback_data: 'role_student' }],
                        [{ text: '👨‍👩‍👧 Я родитель', callback_data: 'role_parent' }],
                        [{ text: '💼 Я взрослый (повышение квалификации)', callback_data: 'role_adult' }]
                    ]
                }
            });
        } else {
            bot.sendMessage(chatId, 'Главное меню QUDEMA:', getMainMenu(user.lives));
        }

    } catch (err) {
        console.error('Ошибка в обработчике /start:', err);
        bot.sendMessage(chatId, '⚠️ Произошла ошибка при запуске бота. Пожалуйста, попробуйте позже.');
    }
});

// обработчик генерации кода привязки tg к веб-аккаунту
bot.onText(/\/link/, async (msg) => {
    const chatId = msg.chat.id;
    try {
        // Генерируем уникальный 6-значный код
        const code = Math.floor(100000 + Math.random() * 900000).toString();
        
        // Очищаем старые коды этого пользователя, если они были
        await pool.query('DELETE FROM auth_codes WHERE telegram_id = $1', [chatId]);
        
        // Записываем код в БД
        await pool.query('INSERT INTO auth_codes (telegram_id, code) VALUES ($1, $2)', [chatId, code]);
        
        bot.sendMessage(
            chatId, 
            `🔑 *Код привязки аккаунта:* \`${code}\`\n\nВведите этот код на сайте в личном кабинете в разделе "Привязать Telegram". Срок действия кода — 10 минут.`, 
            { parse_mode: 'Markdown' }
        );
    } catch (err) {
        console.error('Ошибка при генерации кода привязки:', err);
        bot.sendMessage(chatId, '❌ Произошла ошибка при создании кода привязки. Попробуйте позже.');
    }
});

// Кнопки бота
bot.on('callback_query', async (q) => {
    const data = String(q.data || '');

    // Старые сообщения с inline-кнопками больше не могут менять посещаемость.
    // Любой ответ на перекличку принимается исключительно через сайт.
    if (data.startsWith('att_yes_') || data.startsWith('att_no_') || data.startsWith('reason_')) {
        try {
            await bot.answerCallbackQuery(q.id, {
                text: 'Посещаемость можно подтвердить только в личном кабинете на сайте.'
            });
        } catch (err) {
            console.error('Не удалось обработать устаревшую кнопку посещаемости:', err.message);
        }

        if (q.message?.chat?.id && q.message?.message_id) {
            try {
                await bot.editMessageText(
                    `Эти кнопки больше не активны. Откройте личный кабинет и ответьте на перекличку: ${FRONTEND_URL}/dashboard`,
                    {
                        chat_id: q.message.chat.id,
                        message_id: q.message.message_id,
                        reply_markup: { inline_keyboard: [] }
                    }
                );
            } catch (err) {
                // Сообщение могло быть изменено ранее; главное — callback не меняет БД.
            }
        }
        return;
    }

    const chatId = q.message?.chat?.id;
    if (!chatId) {
        try { await bot.answerCallbackQuery(q.id); } catch (_) {}
        return;
    }

    try {
        const userCheck = await pool.query('SELECT * FROM users WHERE telegram_id = $1', [chatId]);
        const user = userCheck.rows[0];

        if (!user) {
            await bot.answerCallbackQuery(q.id, { text: 'Пользователь не найден в системе.' });
            return;
        }

        const userId = user.id;

        // Attendance callbacks are intentionally not handled here.

        if (data.startsWith('role_')) {
            const selectedRole = data.split('_')[1];
            const allowedRoles = ['student', 'parent', 'adult'];

            if (user.role !== 'none') {
                await bot.answerCallbackQuery(q.id, { text: 'Статус уже выбран.' });
                return;
            }

            if (!allowedRoles.includes(selectedRole)) {
                await bot.answerCallbackQuery(q.id, { text: 'Некорректный статус.' });
                return;
            }

            await pool.query(
                "UPDATE users SET role = $1 WHERE id = $2 AND role = 'none'",
                [selectedRole, userId]
            );

            bot.sendMessage(chatId, 'Статус сохранен! Главное меню:', getMainMenu(user?.lives ?? 4));
        }

        if (data === 'site_login') {
            const token = String(crypto.randomInt(100000, 1000000));

            await pool.query(
                `UPDATE users
                SET site_token = $1,
                    site_token_created_at = CURRENT_TIMESTAMP
                WHERE id = $2`,
                [token, userId]
            );

            await bot.sendMessage(
                chatId,
                `🔐 Ваш одноразовый код для входа на сайт: *${token}*\n\nВведите его на главной странице сайта.\n\nСрок действия: 10 минут.`,
                { parse_mode: 'Markdown' }
            );
        }

        if (data === 'get_link') {
            const groupsRes = await pool.query(`
                SELECT DISTINCT
                    g.id,
                    g.name,
                    g.static_link
                FROM student_groups sg
                JOIN groups g
                ON g.id = sg.group_id
                WHERE sg.student_id = $1

                UNION

                SELECT
                    g.id,
                    g.name,
                    g.static_link
                FROM users u
                JOIN groups g
                ON g.id = u.group_id
                WHERE u.id = $1
                AND u.group_id IS NOT NULL
                AND NOT EXISTS (
                    SELECT 1
                    FROM student_groups sg2
                    WHERE sg2.student_id = u.id
                )

                ORDER BY name
            `, [userId]);

            if (groupsRes.rows.length === 0) {
                await bot.sendMessage(
                    chatId,
                    '📚 Вам пока не назначена ни одна группа.'
                );
                return;
            }

            const keyboard = groupsRes.rows.map(group => [
                {
                    text: `🎓 ${group.name}`,
                    callback_data: `group_link_${group.id}`
                }
            ]);

            await bot.sendMessage(
                chatId,
                '🎥 Выберите группу, для которой нужна ссылка на занятие:',
                {
                    reply_markup: {
                        inline_keyboard: keyboard
                    }
                }
            );
        }

        if (data.startsWith('group_link_')) {
            const rawGroupId = data.replace('group_link_', '');
            const groupId = Number(rawGroupId);

            if (!Number.isInteger(groupId) || groupId <= 0) {
                await bot.answerCallbackQuery(
                    q.id,
                    { text: 'Некорректная группа.' }
                );
                return;
            }

            // Проверяем, состоит ли пользователь в выбранной группе.
            // student_groups — основной источник.
            // users.group_id — fallback для старых аккаунтов.
            const accessRes = await pool.query(`
                SELECT
                    g.id,
                    g.name,
                    g.static_link
                FROM groups g
                WHERE g.id = $1
                AND (
                    EXISTS (
                        SELECT 1
                        FROM student_groups sg
                        WHERE sg.student_id = $2
                            AND sg.group_id = g.id
                    )

                    OR

                    (
                        NOT EXISTS (
                            SELECT 1
                            FROM student_groups sg2
                            WHERE sg2.student_id = $2
                        )
                        AND EXISTS (
                            SELECT 1
                            FROM users u
                            WHERE u.id = $2
                                AND u.group_id = g.id
                        )
                    )
                )
                LIMIT 1
            `, [groupId, userId]);

            if (accessRes.rows.length === 0) {
                await bot.answerCallbackQuery(
                    q.id,
                    { text: 'У вас нет доступа к этой группе.' }
                );
                return;
            }

            const group = accessRes.rows[0];

            if (!group.static_link) {
                await bot.sendMessage(
                    chatId,
                    `🎓 Группа: ${group.name}\n\nСсылка на занятие пока не назначена.`
                );
                return;
            }

            await bot.sendMessage(
                chatId,
                `🎓 Группа: *${group.name}*\n\n🎥 Ссылка на занятие:\n${group.static_link}`,
                {
                    parse_mode: 'Markdown'
                }
            );
        }

        if (data === 'check_lives') {
            bot.sendMessage(chatId, `У вас осталось жизней: ${user?.lives ?? 4} из 4.\nСтарайтесь сдавать домашние задания вовремя!`);
        }
    } catch (err) {
        console.error('Ошибка при обработке кнопки:', err);
    }

    try {
        await bot.answerCallbackQuery(q.id);
    } catch (err) {
        console.error('⚠️ Не удалось ответить на callback-запрос (скорее всего он устарел)');
    }
});

// MIDDLEWARE JWT ДЛЯ ЗАЩИТЫ API
const authenticateToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1]; 

    if (!token) return res.status(401).json({ error: 'Доступ запрещен. Нет токена.' });

    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) {
            return res.status(401).json({
                error: 'Недействительный токен.'
            });
        }
        req.user = user; 
        next();
    });
};

// ВХОД ПО ТГ-КОДУ
app.post(
    '/api/login',
    rateLimit('login-code', 10 * 60 * 1000, 10),
    async (req, res) => {
        const token =
            typeof req.body.token === 'string'
                ? req.body.token.trim()
                : '';

        if (!/^\d{6}$/.test(token)) {
            return res.status(400).json({
                error: 'Код должен состоять из 6 цифр.'
            });
        }

        try {
            const result = await pool.query(
                `SELECT
                    id,
                    email,
                    first_name,
                    role,
                    lives,
                    telegram_id,
                    username
                 FROM users
                 WHERE site_token = $1
                   AND site_token_created_at >
                       CURRENT_TIMESTAMP - INTERVAL '10 minutes'
                 LIMIT 1`,
                [token]
            );

            if (result.rows.length === 0) {
                return res.status(401).json({
                    error: 'Неверный или устаревший код'
                });
            }

            const user = result.rows[0];

            const consumeRes = await pool.query(
                `UPDATE users
                 SET site_token = NULL,
                     site_token_created_at = NULL
                 WHERE id = $1
                   AND site_token = $2
                 RETURNING id`,
                [user.id, token]
            );

            if (consumeRes.rowCount === 0) {
                return res.status(401).json({
                    error: 'Неверный или уже использованный код'
                });
            }

            const authToken = jwt.sign(
                {
                    id: user.id,
                    role: user.role
                },
                JWT_SECRET,
                {
                    expiresIn: '7d'
                }
            );

            return res.json({
                success: true,
                user,
                token: authToken
            });
        } catch (err) {
            console.error('Ошибка входа по Telegram-коду:', err);

            return res.status(500).json({
                error: 'Ошибка сервера'
            });
        }
    }
);

// РЕГИСТРАЦИЯ ПО EMAIL
app.post(
    '/api/register',
    rateLimit('register', 15 * 60 * 1000, 5),
    async (req, res) => {

    const { email, password, first_name, role } = req.body;
    const normalizedEmail =
        typeof email === 'string'
            ? email.trim().toLowerCase()
            : '';
    const normalizedName = typeof first_name === 'string' ? first_name.trim() : '';
    const allowedRoles = ['student', 'parent', 'adult'];
    const safeRole = allowedRoles.includes(role) ? role : 'student';

    if (
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) ||
        !normalizedName ||
        typeof password !== 'string' ||
        password.length < 6
    ) {
        return res.status(400).json({
            error: 'Проверьте Email, имя и пароль (минимум 6 символов).'
        });
    }

    try {
        const hashedPassword = await bcrypt.hash(password, 10);
        const result = await pool.query(
            'INSERT INTO users (email, password_hash, first_name, role) VALUES ($1, $2, $3, $4) RETURNING id, email, first_name, role, lives, telegram_id, username',
            [normalizedEmail, hashedPassword, normalizedName, safeRole]
        );
        const user = result.rows[0];
        
        const authToken = jwt.sign(
            { id: user.id, email: user.email, role: user.role }, 
            JWT_SECRET, 
            { expiresIn: '7d' }
        );

        res.json({ success: true, user: user, token: authToken });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(400).json({ error: 'Пользователь с таким Email уже существует' });
        }
        console.error(err);
        res.status(500).json({ error: 'Ошибка сервера при регистрации' });
    }
});

// ВХОД ПО EMAIL
app.post(

    '/api/login/email',
    rateLimit('email-login', 10 * 60 * 1000, 10),
    async (req, res) => {
        const email =
            typeof req.body.email === 'string'
                ? req.body.email.trim().toLowerCase()
                : '';

        const { password } = req.body;

        if (!email || typeof password !== 'string') {
            return res.status(400).json({
                error: 'Введите Email и пароль.'
            });
        }

    try {
        const result = await pool.query(
            'SELECT id, email, first_name, role, lives, telegram_id, username, password_hash FROM users WHERE email = $1',
            [email]
        );
        if (result.rows.length === 0) {
            return res.status(401).json({ error: 'Пользователь не найден' });
        }
        
        const user = result.rows[0];
        if (!user.password_hash) {
            return res.status(401).json({ error: 'Этот аккаунт зарегистрирован через Telegram. Используйте вход по коду.' });
        }

        const isValid = await bcrypt.compare(password, user.password_hash);
        if (!isValid) {
            return res.status(401).json({ error: 'Неверный пароль' });
        }

        const authToken = jwt.sign(
            { id: user.id, email: user.email, role: user.role }, 
            JWT_SECRET, 
            { expiresIn: '7d' }
        );

        res.json({ success: true, user: user, token: authToken });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка сервера при авторизации' });
    }
});

// СБРОС ПАРОЛЯ
app.post(
    '/api/forgot-password',
    rateLimit('forgot-password', 15 * 60 * 1000, 5),
    async (req, res) => {

    const email =
        typeof req.body.email === 'string'
            ? req.body.email.trim().toLowerCase()
            : '';

    if (!email) {
        return res.status(400).json({
            error: 'Введите корректный Email.'
        });
    }
    try {
        const user = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
        if (user.rows.length === 0) {
            return res.json({ success: true, message: 'Если Email существует, мы отправили письмо.' });
        }

        const resetToken = crypto.randomBytes(20).toString('hex');
        const expireTime = Date.now() + 3600000; 

        await pool.query(
            'UPDATE users SET reset_token = $1, reset_token_exp = $2 WHERE email = $3',
            [resetToken, expireTime, email]
        );

        const resetLink =
            `${FRONTEND_URL}/reset-password/${resetToken}`;

        await transporter.sendMail({
            from: `"QUDEMA" <${MAIL_FROM}>`,
            to: email,
            subject: 'Сброс пароля QUDEMA',
            text: `Для сброса пароля перейдите по ссылке (действительна 1 час): ${resetLink}`,
            html: `<p>Для сброса пароля перейдите по ссылке (действительна 1 час):</p><a href="${resetLink}">${resetLink}</a>`
        });

        res.json({ success: true, message: 'Ссылка для сброса отправлена на почту.' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка при отправке письма' });
    }
});

app.post(
    '/api/reset-password',
    rateLimit('reset-password', 15 * 60 * 1000, 5),
    async (req, res) => {

    const { token, newPassword } = req.body;

    if (typeof token !== 'string' || !token || typeof newPassword !== 'string' || newPassword.length < 6) {
        return res.status(400).json({ error: 'Некорректный токен или пароль. Пароль — минимум 6 символов.' });
    }

    try {
        const user = await pool.query(
            'SELECT id FROM users WHERE reset_token = $1 AND reset_token_exp > $2', 
            [token, Date.now()]
        );

        if (user.rows.length === 0) {
            return res.status(400).json({ error: 'Токен недействителен или просрочен' });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 10);

        await pool.query(
            'UPDATE users SET password_hash = $1, reset_token = NULL, reset_token_exp = NULL WHERE id = $2',
            [hashedPassword, user.rows[0].id]
        );

        res.json({ success: true, message: 'Пароль успешно изменен!' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка при сбросе пароля' });
    }
});

// ПРИВЯЗКА TELEGRAM
app.post(
    '/api/link-telegram',
    authenticateToken,
    rateLimit('link-telegram', 15 * 60 * 1000, 10),
    async (req, res) => {

    const { code } = req.body;

    if (
        typeof code !== 'string' ||
        !/^\d{6}$/.test(code.trim())
    ) {
        return res.status(400).json({
            error: 'Код должен состоять из 6 цифр.'
        });
    }

    const normalizedCode = code.trim();

    const userId = req.user.id;

    try {
        const codeCheck = await pool.query(`
            SELECT telegram_id
            FROM auth_codes
            WHERE code = $1
              AND created_at >= CURRENT_TIMESTAMP - INTERVAL '10 minutes'
            LIMIT 1
        `, [code]);
        
        if (codeCheck.rows.length === 0) {
            return res.status(400).json({ error: 'Неверный или устаревший код' });
        }

        const telegramId = codeCheck.rows[0].telegram_id;

        const existingUser = await pool.query('SELECT id FROM users WHERE telegram_id = $1', [telegramId]);
        if (existingUser.rows.length > 0 && existingUser.rows[0].id !== userId) {
            return res.status(400).json({ error: 'Этот Telegram уже привязан к другому аккаунту' });
        }

        await pool.query('UPDATE users SET telegram_id = $1 WHERE id = $2', [telegramId, userId]);
        await pool.query('DELETE FROM auth_codes WHERE code = $1', [code]);

        res.json({
            success: true,
            message: 'Telegram успешно привязан!',
            telegram_id: telegramId
        });

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка сервера' });
    }
});

// УВЕДОМЛЕНИЕ ПРЕПОДАВАТЕЛЯ ПО ПОСЕЩАЕМОСТИ
async function sendAttendanceStatusToTeacher(sessionId) {
    try {
        const sessionRes = await pool.query(`
            SELECT s.id, s.group_id, s.status AS session_status,
                   g.teacher_id, g.name AS group_name
            FROM attendance_sessions s
            JOIN groups g ON g.id = s.group_id
            WHERE s.id = $1
        `, [sessionId]);
        if (sessionRes.rows.length === 0) return;
        const session = sessionRes.rows[0];
        if (!session.teacher_id) return;

        const teacherRes = await pool.query(
            'SELECT id, telegram_id, email FROM users WHERE id = $1',
            [session.teacher_id]
        );
        if (teacherRes.rows.length === 0) return;
        const teacher = teacherRes.rows[0];

        const statsRes = await pool.query(`
            SELECT COUNT(*) AS total,
                   COUNT(*) FILTER (WHERE status = 'confirmed') AS confirmed,
                   COUNT(*) FILTER (WHERE status = 'absent') AS absent,
                   COUNT(*) FILTER (WHERE status = 'pending') AS pending
            FROM attendance WHERE session_id = $1
        `, [sessionId]);
        const { total, confirmed, absent, pending } = statsRes.rows[0];
        const pendingCount = Number(pending);
        let messageText;

        if (pendingCount === 0) {
            const closeRes = await pool.query(`
                UPDATE attendance_sessions
                SET status = 'closed', closed_at = CURRENT_TIMESTAMP
                WHERE id = $1 AND status = 'active'
                RETURNING id
            `, [sessionId]);
            if (closeRes.rows.length === 0) return;

            messageText = Number(absent) === 0
                ? `Все ученики группы «${session.group_name}» подтвердили присутствие: ${confirmed} из ${total}.`
                : `Опрос группы «${session.group_name}» завершён. Придут: ${confirmed}; пропустят: ${absent}. Подробности доступны в личном кабинете.`;
        } else {
            messageText = `Обновление посещаемости группы «${session.group_name}»: подтвердили ${confirmed} из ${total}. Ответа ожидают от ${pendingCount}.`;
        }

        await sendUserNotification(teacher, {
            subject: `Посещаемость — ${session.group_name}`,
            text: messageText
        });
    } catch (err) {
        console.error('Ошибка отправки уведомления преподавателю:', err);
    }
}

// ОПРОС ПОСЕЩАЕМОСТИ
app.post('/api/teacher/start-attendance', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') {
        return res.status(403).json({ error: 'Доступ запрещен' });
    }

    const groupId = Number(req.body.groupId);

    if (!Number.isInteger(groupId) || groupId <= 0) {
        return res.status(400).json({ error: 'Некорректный groupId' });
    }

    const client = await pool.connect();

    try {
        const groupRes = await client.query(`
            SELECT id, name
            FROM groups
            WHERE id = $1 AND teacher_id = $2
        `, [groupId, req.user.id]);

        if (groupRes.rows.length === 0) {
            return res.status(403).json({ error: 'Вы не являетесь преподавателем этой группы' });
        }

        const studentsRes = await client.query(`
            SELECT DISTINCT u.id, u.telegram_id, u.email, u.first_name
            FROM users u
            WHERE u.role = 'student'
              AND (
                EXISTS (
                    SELECT 1
                    FROM student_groups sg
                    WHERE sg.student_id = u.id
                      AND sg.group_id = $1
                )
                OR (
                    u.group_id = $1
                    AND NOT EXISTS (
                        SELECT 1
                        FROM student_groups sg_legacy
                        WHERE sg_legacy.student_id = u.id
                    )
                )
              )
            ORDER BY u.first_name, u.id
        `, [groupId]);

        if (studentsRes.rows.length === 0) {
            return res.status(400).json({ error: 'В этой группе пока нет учеников.' });
        }

        const activeSessionRes = await client.query(`
            SELECT id
            FROM attendance_sessions
            WHERE group_id = $1 AND status = 'active'
            LIMIT 1
        `, [groupId]);

        if (activeSessionRes.rows.length > 0) {
            return res.status(409).json({
                error: 'Для этой группы уже запущен активный опрос.',
                sessionId: Number(activeSessionRes.rows[0].id)
            });
        }

        await client.query('BEGIN');

        const sessionRes = await client.query(`
            INSERT INTO attendance_sessions (group_id, started_by, status)
            VALUES ($1, $2, 'active')
            RETURNING id, group_id, created_at
        `, [groupId, req.user.id]);

        const session = sessionRes.rows[0];

        for (const student of studentsRes.rows) {
            await client.query(`
                INSERT INTO attendance (group_id, student_id, session_id, status)
                VALUES ($1, $2, $3, 'pending')
                ON CONFLICT DO NOTHING
            `, [groupId, student.id, session.id]);
        }

        await client.query('COMMIT');

        let parentRecipients = [];
        try {
            parentRecipients = await getParentsForStudents(studentsRes.rows.map(student => student.id));
        } catch (parentLookupError) {
            console.error('Не удалось найти родителей для уведомления о перекличке:', parentLookupError.message);
        }

        const notificationTasks = studentsRes.rows.map(student => sendUserNotification(student, {
            subject: 'Подтвердите присутствие на занятии',
            text: `Подтверждение занятия для ${student.first_name}. Ответить можно только в личном кабинете на сайте: ${FRONTEND_URL}/dashboard`
        }));

        for (const parent of parentRecipients) {
            notificationTasks.push(sendUserNotification(parent, {
                subject: 'Перекличка — уведомление родителю',
                text: `Для ученика ${parent.child_names || 'из вашей семьи'} запущена перекличка. Ответ должен дать сам ученик в личном кабинете. Посмотреть информацию можно на сайте: ${FRONTEND_URL}/dashboard`
            }));
        }

        await Promise.all(notificationTasks);

        res.json({
            success: true,
            sessionId: Number(session.id),
            message: `Опрос успешно запущен для группы «${groupRes.rows[0].name}»!`
        });
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch (_) {
            // rollback мог быть не нужен, если ошибка произошла до BEGIN
        }

        console.error(err);

        if (err.code === '23505') {
            return res.status(409).json({
                error: 'Для этой группы уже запущен активный опрос.'
            });
        }

        res.status(500).json({ error: 'Ошибка сервера при запуске опроса' });
    } finally {
        client.release();
    }
});

// Список активных опросов всех групп преподавателя. Используется для восстановления интерфейса.
app.get('/api/teacher/attendance/active', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') {
        return res.status(403).json({ error: 'Доступ только для преподавателя' });
    }
    try {
        const result = await pool.query(`
            SELECT s.id, s.created_at, g.name AS group_name
            FROM attendance_sessions s
            JOIN groups g ON g.id = s.group_id
            WHERE g.teacher_id = $1 AND s.status = 'active'
            ORDER BY s.created_at DESC
        `, [req.user.id]);
        res.json(result.rows.map(row => ({ id: Number(row.id), group_name: row.group_name })));
    } catch (err) {
        console.error('Ошибка загрузки активных опросов:', err);
        res.status(500).json({ error: 'Не удалось загрузить активные опросы' });
    }
});

// ПОЛУЧЕНИЕ РЕЗУЛЬТАТОВ ПЕРЕКЛИЧКИ
app.get('/api/teacher/attendance/:sessionId', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') {
        return res.status(403).json({
            error: 'Доступ только для преподавателя'
        });
    }

    const sessionId = Number(req.params.sessionId);

    if (!Number.isInteger(sessionId) || sessionId <= 0) {
        return res.status(400).json({
            error: 'Некорректный sessionId'
        });
    }

    try {
        const sessionRes = await pool.query(`
            SELECT
                s.id,
                s.group_id,
                s.started_by,
                s.status,
                s.created_at,
                s.closed_at,
                g.name AS group_name
            FROM attendance_sessions s
            JOIN groups g
              ON g.id = s.group_id
            WHERE s.id = $1
              AND g.teacher_id = $2
            LIMIT 1
        `, [sessionId, req.user.id]);

        if (sessionRes.rows.length === 0) {
            return res.status(404).json({
                error: 'Опрос не найден или не принадлежит вам'
            });
        }

        const studentsRes = await pool.query(`
            SELECT
                a.student_id,
                u.first_name,
                u.username,
                a.status,
                a.reason,
                a.updated_at
            FROM attendance a
            JOIN users u
              ON u.id = a.student_id
            WHERE a.session_id = $1
            ORDER BY u.first_name, u.id
        `, [sessionId]);

        const statsRes = await pool.query(`
            SELECT
                COUNT(*) AS total,
                COUNT(*) FILTER (
                    WHERE status = 'confirmed'
                ) AS confirmed,
                COUNT(*) FILTER (
                    WHERE status = 'absent'
                ) AS absent,
                COUNT(*) FILTER (
                    WHERE status = 'pending'
                ) AS pending
            FROM attendance
            WHERE session_id = $1
        `, [sessionId]);

        res.json({
            session: sessionRes.rows[0],
            stats: statsRes.rows[0],
            students: studentsRes.rows
        });

    } catch (err) {
        console.error(
            'Ошибка получения результатов посещаемости:',
            err
        );

        res.status(500).json({
            error: 'Ошибка сервера'
        });
    }
});


// ПРИНУДИТЕЛЬНОЕ ЗАКРЫТИЕ ПЕРЕКЛИЧКИ
app.post('/api/teacher/attendance/:sessionId/close', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') {
        return res.status(403).json({
            error: 'Доступ только для преподавателя'
        });
    }

    const sessionId = Number(req.params.sessionId);

    if (!Number.isInteger(sessionId) || sessionId <= 0) {
        return res.status(400).json({
            error: 'Некорректный sessionId'
        });
    }

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const sessionRes = await client.query(`
            SELECT
                s.id,
                s.group_id,
                g.name AS group_name
            FROM attendance_sessions s
            JOIN groups g
              ON g.id = s.group_id
            WHERE s.id = $1
              AND g.teacher_id = $2
              AND s.status = 'active'
            LIMIT 1
        `, [sessionId, req.user.id]);

        if (sessionRes.rows.length === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                error: 'Активный опрос не найден'
            });
        }

        // Все ученики, которые не ответили, считаются пропустившими
        await client.query(`
            UPDATE attendance
            SET
                status = 'absent',
                reason = COALESCE(reason, 'Не подтвердил(а) присутствие'),
                updated_at = CURRENT_TIMESTAMP
            WHERE session_id = $1
              AND status = 'pending'
        `, [sessionId]);

        await client.query(`
            UPDATE attendance_sessions
            SET
                status = 'closed',
                closed_at = CURRENT_TIMESTAMP
            WHERE id = $1
              AND status = 'active'
        `, [sessionId]);

        await client.query('COMMIT');

        res.json({
            success: true,
            message: 'Опрос закрыт.',
            groupName: sessionRes.rows[0].group_name
        });

    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch (_) {}

        console.error(
            'Ошибка закрытия посещаемости:',
            err
        );

        res.status(500).json({
            error: 'Ошибка сервера при закрытии опроса'
        });
    } finally {
        client.release();
    }
});

// ПОЛУЧЕНИЕ СТАТУСА ПОСЕЩАЕМОСТИ ДЛЯ САЙТА
app.get('/api/student/attendance-status', authenticateToken, async (req, res) => {
    if (req.user.role !== 'student') {
        return res.status(403).json({ error: 'Доступ только для учеников' });
    }

    try {
        const result = await pool.query(`
            SELECT
                a.id,
                a.session_id,
                a.group_id,
                g.name AS group_name,
                a.status,
                a.reason,
                s.created_at AS session_created_at
            FROM attendance a
            JOIN attendance_sessions s ON s.id = a.session_id
            JOIN groups g ON g.id = a.group_id
            WHERE a.student_id = $1
              AND a.status = 'pending'
              AND s.status = 'active'
            ORDER BY s.created_at DESC, a.id DESC
            LIMIT 1
        `, [req.user.id]);

        res.json(result.rows[0] || null);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка сервера' });
    }
});

// ОТВЕТ СТУДЕНТА ЧЕРЕЗ САЙТ
app.post('/api/student/submit-attendance', authenticateToken, async (req, res) => {
    if (req.user.role !== 'student') {
        return res.status(403).json({ error: 'Доступ только для учеников' });
    }

    const studentId = req.user.id;
    const status = req.body.status;
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';

    if (!['confirmed', 'absent'].includes(status)) {
        return res.status(400).json({ error: 'Некорректный статус посещаемости' });
    }

    const sessionIdFromBody = Number(req.body.sessionId);
    let sessionId = Number.isInteger(sessionIdFromBody) && sessionIdFromBody > 0
        ? sessionIdFromBody
        : null;

    try {
        // Временная обратная совместимость: если старый frontend прислал groupId,
        // берём последнюю активную pending-сессию этой группы.
        if (!sessionId) {
            const groupId = Number(req.body.groupId);
            if (!Number.isInteger(groupId) || groupId <= 0) {
                return res.status(400).json({ error: 'Не указан sessionId' });
            }

            const fallbackRes = await pool.query(`
                SELECT a.session_id
                FROM attendance a
                JOIN attendance_sessions s ON s.id = a.session_id
                WHERE a.student_id = $1
                  AND a.group_id = $2
                  AND a.status = 'pending'
                  AND s.status = 'active'
                  AND (
                    EXISTS (
                        SELECT 1
                        FROM student_groups sg
                        WHERE sg.student_id = a.student_id
                          AND sg.group_id = a.group_id
                    )
                    OR (
                        NOT EXISTS (
                            SELECT 1
                            FROM student_groups sg_legacy
                            WHERE sg_legacy.student_id = a.student_id
                        )
                        AND EXISTS (
                            SELECT 1
                            FROM users u
                            WHERE u.id = a.student_id
                              AND u.group_id = a.group_id
                        )
                    )
                  )
                ORDER BY s.created_at DESC
                LIMIT 1
            `, [studentId, groupId]);

            sessionId = fallbackRes.rows[0]?.session_id ? Number(fallbackRes.rows[0].session_id) : null;
        }

        if (!sessionId) {
            return res.status(404).json({ error: 'Активный опрос не найден' });
        }

        const attendanceRes = await pool.query(`
            SELECT a.id, a.group_id, a.status, s.status AS session_status
            FROM attendance a
            JOIN attendance_sessions s ON s.id = a.session_id
            WHERE a.session_id = $1
              AND a.student_id = $2
              AND (
                EXISTS (
                    SELECT 1
                    FROM student_groups sg
                    WHERE sg.student_id = a.student_id
                      AND sg.group_id = a.group_id
                )
                OR (
                    NOT EXISTS (
                        SELECT 1
                        FROM student_groups sg_legacy
                        WHERE sg_legacy.student_id = a.student_id
                    )
                    AND EXISTS (
                        SELECT 1
                        FROM users u
                        WHERE u.id = a.student_id
                          AND u.group_id = a.group_id
                    )
                )
              )
        `, [sessionId, studentId]);

        if (attendanceRes.rows.length === 0) {
            return res.status(404).json({ error: 'Опрос не найден или ученик не состоит в этой группе' });
        }

        const attendance = attendanceRes.rows[0];

        if (attendance.session_status !== 'active') {
            return res.status(409).json({ error: 'Опрос уже закрыт' });
        }

        if (attendance.status !== 'pending') {
            return res.status(409).json({ error: 'Ответ по этому опросу уже сохранен' });
        }

        const updateRes = await pool.query(`
            UPDATE attendance
            SET status = $1,
                reason = $2,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $3
              AND status = 'pending'
            RETURNING id, group_id, session_id, status, reason
        `, [status, reason || null, attendance.id]);

        if (updateRes.rows.length === 0) {
            return res.status(409).json({ error: 'Ответ уже был сохранен другим запросом' });
        }

        await sendAttendanceStatusToTeacher(sessionId);

        try {
            const studentRes = await pool.query(
                'SELECT first_name FROM users WHERE id = $1',
                [studentId]
            );
            const studentName = studentRes.rows[0]?.first_name || 'Ученик';
            const statusText = status === 'confirmed'
                ? 'подтвердил(а) присутствие на занятии'
                : `сообщил(а), что не сможет присутствовать${reason ? ` (причина: ${reason})` : ''}`;
            const parents = await getParentsForStudents([studentId]);
            await Promise.all(parents.map(parent => sendUserNotification(parent, {
                subject: 'Ответ ребёнка на перекличку',
                text: `${studentName} ${statusText}. Подробности доступны в родительском кабинете: ${FRONTEND_URL}/dashboard`
            })));
        } catch (parentNotifyError) {
            console.error('Не удалось уведомить родителей об ответе на перекличку:', parentNotifyError.message);
        }

        res.json({ success: true, attendance: updateRes.rows[0] });
    } catch (err) {
        console.error('Ошибка подтверждения посещаемости:', err);
        res.status(500).json({ error: 'Ошибка сохранения ответа' });
    }
});

//все активные опросы ученика
app.get('/api/student/attendance-status/all', authenticateToken, async (req, res) => {
    if (req.user.role !== 'student') {
        return res.status(403).json({ error: 'Доступ только для учеников' });
    }

    try {
        const result = await pool.query(`
            SELECT
                a.id,
                a.session_id,
                a.group_id,
                g.name AS group_name,
                a.status,
                a.reason,
                s.created_at AS session_created_at
            FROM attendance a
            JOIN attendance_sessions s ON s.id = a.session_id
            JOIN groups g ON g.id = a.group_id
            WHERE a.student_id = $1
              AND a.status = 'pending'
              AND s.status = 'active'
              AND (
                EXISTS (
                    SELECT 1
                    FROM student_groups sg
                    WHERE sg.student_id = a.student_id
                      AND sg.group_id = a.group_id
                )
                OR (
                    NOT EXISTS (
                        SELECT 1
                        FROM student_groups sg_legacy
                        WHERE sg_legacy.student_id = a.student_id
                    )
                    AND EXISTS (
                        SELECT 1
                        FROM users u
                        WHERE u.id = a.student_id
                          AND u.group_id = a.group_id
                    )
                )
              )
            ORDER BY s.created_at DESC, a.id DESC
        `, [req.user.id]);

        res.json(result.rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Ошибка сервера' });
    }
});

// РОДИТЕЛЬСКИЙ КАБИНЕТ
app.get('/api/parent/dashboard', authenticateToken, async (req, res) => {
    if (req.user.role !== 'parent') {
        return res.status(403).json({
            error: 'Доступ только для родителей'
        });
    }

    try {
        // Сейчас parent_child хранит привязку одного ребенка.
        // Архитектуру самой связи пока не меняем.
        const parentRes = await pool.query(
            'SELECT child_id FROM parent_child WHERE parent_id = $1 LIMIT 1',
            [req.user.id]
        );

        const childId = parentRes.rows[0]?.child_id;

        if (!childId) {
            return res.status(400).json({
                error: 'К вашему аккаунту еще не привязан ученик.'
            });
        }

        // Информация о ребенке
        const childRes = await pool.query(`
            SELECT
                u.id,
                u.first_name,
                u.lives,
                u.telegram_id
            FROM users u
            WHERE u.id = $1
              AND u.role = 'student'
        `, [childId]);

        if (childRes.rows.length === 0) {
            return res.status(404).json({
                error: 'Ученик не найден.'
            });
        }

        const child = childRes.rows[0];

        // Все группы ребенка.
        // student_groups — основной источник.
        // users.group_id остается fallback для старых аккаунтов.
        const groupsRes = await pool.query(`
            SELECT
                g.id,
                g.name,
                g.static_link,
                g.teacher_id,
                t.first_name AS teacher_name
            FROM student_groups sg
            JOIN groups g
              ON g.id = sg.group_id
            LEFT JOIN users t
              ON t.id = g.teacher_id
            WHERE sg.student_id = $1

            UNION

            SELECT
                g.id,
                g.name,
                g.static_link,
                g.teacher_id,
                t.first_name AS teacher_name
            FROM users u
            JOIN groups g
              ON g.id = u.group_id
            LEFT JOIN users t
              ON t.id = g.teacher_id
            WHERE u.id = $1
              AND u.group_id IS NOT NULL
              AND NOT EXISTS (
                  SELECT 1
                  FROM student_groups sg2
                  WHERE sg2.student_id = u.id
              )

            ORDER BY name
        `, [childId]);

        const groups = groupsRes.rows;

        // Домашние задания только из групп ребенка
        const homeworksRes = await pool.query(`
            SELECT
                h.id,
                h.title,
                h.description,
                h.deadline,
                h.file_url,
                COALESCE(
                    (
                        SELECT json_agg(
                            json_build_object(
                                'id', ha.id,
                                'file_url', ha.file_url,
                                'original_name', ha.original_name,
                                'mime_type', ha.mime_type,
                                'size_bytes', ha.size_bytes
                            ) ORDER BY ha.id
                        )
                        FROM homework_attachments ha
                        WHERE ha.homework_id = h.id
                    ),
                    CASE
                        WHEN h.file_url IS NULL THEN '[]'::json
                        ELSE json_build_array(json_build_object(
                            'id', NULL,
                            'file_url', h.file_url,
                            'original_name', regexp_replace(h.file_url, '^.*/', ''),
                            'mime_type', NULL,
                            'size_bytes', 0
                        ))
                    END
                ) AS teacher_files,
                h.group_id,
                g.name AS group_name,
                s.status,
                s.feedback,
                s.submission_link,
                s.submission_file_url
            FROM homeworks h
            JOIN groups g
              ON g.id = h.group_id
            LEFT JOIN submissions s
              ON s.homework_id = h.id
             AND s.student_id = $1
            WHERE EXISTS (
                SELECT 1
                FROM student_groups sg
                WHERE sg.student_id = $1
                  AND sg.group_id = h.group_id
            )
            OR (
                NOT EXISTS (
                    SELECT 1
                    FROM student_groups sg2
                    WHERE sg2.student_id = $1
                )
                AND h.group_id = (
                    SELECT group_id
                    FROM users
                    WHERE id = $1
                )
            )
            ORDER BY h.id DESC
        `, [childId]);

        // История посещаемости ребенка
        const attendanceRes = await pool.query(`
            SELECT
                a.id,
                a.session_id,
                a.group_id,
                g.name AS group_name,
                a.status,
                a.reason,
                s.status AS session_status,
                s.created_at AS session_created_at,
                s.closed_at AS session_closed_at
            FROM attendance a
            JOIN groups g
              ON g.id = a.group_id
            JOIN attendance_sessions s
              ON s.id = a.session_id
            WHERE a.student_id = $1
            ORDER BY s.created_at DESC, a.id DESC
            LIMIT 30
        `, [childId]);

        res.json({
            child,
            groups,
            homeworks: homeworksRes.rows,
            attendance: attendanceRes.rows
        });

    } catch (err) {
        console.error('Ошибка при загрузке данных родителя:', err);

        res.status(500).json({
            error: 'Ошибка сервера при загрузке данных родителя'
        });
    }
});

// СПИСОК СТУДЕНТОВ УЧИТЕЛЯ
app.get('/api/students', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') {
        return res.status(403).json({ error: 'Доступ только для преподавателя' });
    }

    const teacherId = req.user.id;

    try {
        // Получаем эффективные группы ученика.
        // Основной источник — student_groups.
        // users.group_id используется только для старых аккаунтов,
        // у которых еще нет ни одной записи в student_groups.
        const studentsRes = await pool.query(`
            WITH effective_memberships AS (
                SELECT
                    sg.student_id,
                    sg.group_id
                FROM student_groups sg
                JOIN groups g ON g.id = sg.group_id
                WHERE g.teacher_id = $1

                UNION

                SELECT
                    u.id AS student_id,
                    u.group_id
                FROM users u
                JOIN groups g ON g.id = u.group_id
                WHERE u.role = 'student'
                  AND u.group_id IS NOT NULL
                  AND g.teacher_id = $1
                  AND NOT EXISTS (
                      SELECT 1
                      FROM student_groups sg
                      WHERE sg.student_id = u.id
                  )
            )
            SELECT
                u.id,
                u.username,
                u.first_name,
                u.telegram_id,
                u.lives,

                COALESCE(
                    json_agg(
                        json_build_object(
                            'id', g.id,
                            'name', g.name,
                            'static_link', g.static_link
                        )
                        ORDER BY g.id
                    ) FILTER (WHERE g.id IS NOT NULL),
                    '[]'::json
                ) AS groups,

                COALESCE(
                    string_agg(g.name, ', ' ORDER BY g.name),
                    ''
                ) AS group_name

            FROM effective_memberships em
            JOIN users u ON u.id = em.student_id
            JOIN groups g ON g.id = em.group_id

            WHERE u.role = 'student'

            GROUP BY
                u.id,
                u.username,
                u.first_name,
                u.telegram_id,
                u.lives

            ORDER BY u.first_name, u.id
        `, [teacherId]);

        const students = studentsRes.rows;

        // Для каждого ученика показываем только ДЗ,
        // созданные этим преподавателем и относящиеся
        // к группам, в которых состоит ученик.
        for (const student of students) {
            const hwRes = await pool.query(`
                SELECT
                    h.id AS homework_id,
                    h.title,
                    s.status,
                    s.submission_link,
                    s.submission_file_url AS student_file,
                    COALESCE(
                        (
                            SELECT json_agg(
                                json_build_object(
                                    'id', sa.id,
                                    'file_url', sa.file_url,
                                    'original_name', sa.original_name,
                                    'mime_type', sa.mime_type,
                                    'size_bytes', sa.size_bytes
                                ) ORDER BY sa.id
                            )
                            FROM submission_attachments sa
                            WHERE sa.homework_id = h.id AND sa.student_id = $1
                        ),
                        CASE
                            WHEN s.submission_file_url IS NULL THEN '[]'::json
                            ELSE json_build_array(json_build_object(
                                'id', NULL,
                                'file_url', s.submission_file_url,
                                'original_name', regexp_replace(s.submission_file_url, '^.*/', ''),
                                'mime_type', NULL,
                                'size_bytes', 0
                            ))
                        END
                    ) AS student_files
                FROM homeworks h

                LEFT JOIN submissions s
                    ON h.id = s.homework_id
                   AND s.student_id = $1

                WHERE h.created_by = $2
                  AND (
                      EXISTS (
                          SELECT 1
                          FROM student_groups sg
                          WHERE sg.student_id = $1
                            AND sg.group_id = h.group_id
                      )

                      OR

                      (
                          NOT EXISTS (
                              SELECT 1
                              FROM student_groups sg2
                              WHERE sg2.student_id = $1
                          )
                          AND h.group_id = (
                              SELECT group_id
                              FROM users
                              WHERE id = $1
                          )
                      )
                  )

                ORDER BY h.id DESC
            `, [student.id, teacherId]);

            student.homeworks = hwRes.rows;
        }

        res.json(students);

    } catch (err) {
        console.error('Ошибка при получении списка студентов:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    }
});

// ГРУППЫ ПРЕПОДАВАТЕЛЯ
app.get('/api/teacher/groups', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') {
        return res.status(403).json({ error: 'Доступ только для преподавателя' });
    }

    try {
        const groupsRes = await pool.query(`
            SELECT id, name, static_link, teacher_id, created_at
            FROM groups
            WHERE teacher_id = $1
            ORDER BY name, id
        `, [req.user.id]);

        res.json(groupsRes.rows);
    } catch (err) {
        console.error('Ошибка при получении групп преподавателя:', err);
        res.status(500).json({ error: 'Ошибка при получении групп' });
    }
});

// ДОСТУПНЫЕ УЧЕНИКИ ДЛЯ ДОБАВЛЕНИЯ В ГРУППУ
app.get('/api/teacher/groups/:groupId/available-students', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') {
        return res.status(403).json({
            error: 'Доступ только для преподавателя'
        });
    }

    const groupId = Number(req.params.groupId);

    if (!Number.isInteger(groupId) || groupId <= 0) {
        return res.status(400).json({
            error: 'Некорректная группа'
        });
    }

    try {
        // Проверяем, принадлежит ли группа преподавателю
        const groupAccess = await pool.query(
            'SELECT id, name FROM groups WHERE id = $1 AND teacher_id = $2',
            [groupId, req.user.id]
        );

        if (groupAccess.rowCount === 0) {
            return res.status(404).json({
                error: 'Группа не найдена или не принадлежит вам'
            });
        }

        // Все ученики, которые еще не состоят в этой группе
        const studentsRes = await pool.query(`
            SELECT
                u.id,
                u.first_name,
                u.username,
                u.telegram_id
            FROM users u
            WHERE u.role = 'student'
              AND NOT EXISTS (
                  SELECT 1
                  FROM student_groups sg
                  WHERE sg.student_id = u.id
                    AND sg.group_id = $1
              )
              AND NOT (
                  u.group_id = $1
                  AND NOT EXISTS (
                      SELECT 1
                      FROM student_groups sg_legacy
                      WHERE sg_legacy.student_id = u.id
                  )
              )
            ORDER BY u.first_name, u.id
        `, [groupId]);

        res.json(studentsRes.rows);

    } catch (err) {
        console.error('Ошибка получения доступных учеников:', err);

        res.status(500).json({
            error: 'Ошибка сервера'
        });
    }
});


// ДОБАВЛЕНИЕ УЧЕНИКА В ГРУППУ
app.post('/api/teacher/groups/:groupId/students', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') {
        return res.status(403).json({
            error: 'Доступ только для преподавателя'
        });
    }

    const groupId = Number(req.params.groupId);
    const studentId = Number(req.body.studentId);

    if (
        !Number.isInteger(groupId) ||
        groupId <= 0 ||
        !Number.isInteger(studentId) ||
        studentId <= 0
    ) {
        return res.status(400).json({
            error: 'Некорректная группа или ученик'
        });
    }

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // Проверяем группу
        const groupRes = await client.query(`
            SELECT id, name
            FROM groups
            WHERE id = $1
              AND teacher_id = $2
        `, [groupId, req.user.id]);

        if (groupRes.rowCount === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                error: 'Группа не найдена или не принадлежит вам'
            });
        }

        // Проверяем ученика
        const studentRes = await client.query(`
            SELECT id, first_name
            FROM users
            WHERE id = $1
              AND role = 'student'
        `, [studentId]);

        if (studentRes.rowCount === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                error: 'Ученик не найден'
            });
        }

        // Переносим старую связь users.group_id в student_groups до добавления
        // следующей группы. Иначе первая (legacy) группа может потеряться.
        const legacyGroupRes = await client.query(`
            SELECT group_id
            FROM users
            WHERE id = $1 AND group_id IS NOT NULL
            FOR UPDATE
        `, [studentId]);

        const legacyGroupId = legacyGroupRes.rows[0]?.group_id;
        if (legacyGroupId) {
            await client.query(`
                INSERT INTO student_groups (student_id, group_id)
                VALUES ($1, $2)
                ON CONFLICT (student_id, group_id) DO NOTHING
            `, [studentId, legacyGroupId]);
        }

        // Основная новая связь
        await client.query(`
            INSERT INTO student_groups (
                student_id,
                group_id
            )
            VALUES ($1, $2)
            ON CONFLICT (student_id, group_id) DO NOTHING
        `, [studentId, groupId]);

        // Legacy-совместимость:
        // если у ученика вообще нет старой group_id,
        // заполняем её первой группой.
        await client.query(`
            UPDATE users
            SET group_id = $1
            WHERE id = $2
              AND group_id IS NULL
        `, [groupId, studentId]);

        await client.query('COMMIT');

        res.json({
            success: true,
            message: `Ученик «${studentRes.rows[0].first_name}» добавлен в группу.`
        });

    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch (_) {}

        console.error('Ошибка добавления ученика в группу:', err);

        res.status(500).json({
            error: 'Ошибка сервера при добавлении ученика'
        });
    } finally {
        client.release();
    }
});


// УДАЛЕНИЕ УЧЕНИКА ИЗ ГРУППЫ
app.delete('/api/teacher/groups/:groupId/students/:studentId', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') {
        return res.status(403).json({
            error: 'Доступ только для преподавателя'
        });
    }

    const groupId = Number(req.params.groupId);
    const studentId = Number(req.params.studentId);

    if (
        !Number.isInteger(groupId) ||
        groupId <= 0 ||
        !Number.isInteger(studentId) ||
        studentId <= 0
    ) {
        return res.status(400).json({
            error: 'Некорректная группа или ученик'
        });
    }

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // Проверяем, что группа принадлежит преподавателю
        const groupRes = await client.query(`
            SELECT id, name
            FROM groups
            WHERE id = $1
              AND teacher_id = $2
        `, [groupId, req.user.id]);

        if (groupRes.rowCount === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                error: 'Группа не найдена или не принадлежит вам'
            });
        }

        // Удаляем membership
        const deleteRes = await client.query(`
            DELETE FROM student_groups
            WHERE student_id = $1
              AND group_id = $2
            RETURNING student_id
        `, [studentId, groupId]);

        const legacyMembershipRes = await client.query(`
            SELECT 1
            FROM users
            WHERE id = $1
              AND role = 'student'
              AND group_id = $2
        `, [studentId, groupId]);

        if (deleteRes.rowCount === 0 && legacyMembershipRes.rowCount === 0) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                error: 'Ученик не состоит в этой группе'
            });
        }

        // Legacy group_id:
        // если старое поле указывало на удаленную группу,
        // переключаем его на оставшуюся группу.
        await client.query(`
            UPDATE users u
            SET group_id = (
                SELECT sg.group_id
                FROM student_groups sg
                WHERE sg.student_id = u.id
                ORDER BY sg.joined_at ASC, sg.group_id ASC
                LIMIT 1
            )
            WHERE u.id = $1
              AND u.group_id = $2
        `, [studentId, groupId]);

        // Если групп больше нет, group_id станет NULL
        // благодаря отсутствию результата подзапроса.
        await client.query(`
            UPDATE users
            SET group_id = NULL
            WHERE id = $1
              AND NOT EXISTS (
                  SELECT 1
                  FROM student_groups sg
                  WHERE sg.student_id = $1
              )
              AND group_id = $2
        `, [studentId, groupId]);

        await client.query('COMMIT');

        res.json({
            success: true,
            message: 'Ученик удален из группы.'
        });

    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch (_) {}

        console.error('Ошибка удаления ученика из группы:', err);

        res.status(500).json({
            error: 'Ошибка сервера при удалении ученика'
        });
    } finally {
        client.release();
    }
});

// ИЗМЕНЕНИЕ ЖИЗНЕЙ
app.put('/api/students/:id/lives', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') {
        return res.status(403).json({ error: 'Нет доступа. Только преподаватель может изменять количество жизней.' });
    }

    const studentId = Number(req.params.id);
    const lives = Number(req.body.lives);
    if (!Number.isInteger(studentId) || studentId <= 0 || !Number.isInteger(lives) || lives < 0 || lives > 4) {
        return res.status(400).json({ error: 'Укажите корректного ученика и количество жизней от 0 до 4.' });
    }

    try {
        const accessRes = await pool.query(`
            SELECT 1
            FROM users u
            WHERE u.id = $1 AND u.role = 'student'
              AND (
                EXISTS (
                    SELECT 1 FROM student_groups sg
                    JOIN groups g ON g.id = sg.group_id
                    WHERE sg.student_id = u.id AND g.teacher_id = $2
                )
                OR EXISTS (
                    SELECT 1 FROM groups g
                    WHERE g.id = u.group_id AND g.teacher_id = $2
                )
              )
            LIMIT 1
        `, [studentId, req.user.id]);
        if (accessRes.rowCount === 0) {
            return res.status(404).json({ error: 'Ученик не найден в ваших группах.' });
        }

        const updateRes = await pool.query(
            "UPDATE users SET lives = $1 WHERE id = $2 AND role = 'student' RETURNING id, telegram_id, email, first_name",
            [lives, studentId]
        );

        if (updateRes.rows.length === 0) {
            return res.status(404).json({ error: 'Пользователь не найден' });
        }

        const student = updateRes.rows[0];

        const heartEmojis = '❤️'.repeat(lives) || '💀 (0)';
        const livesMessage = `Преподаватель изменил количество жизней. Теперь у ученика: ${heartEmojis}`;
        await sendUserNotification(student, {
            subject: 'Изменение количества жизней QUDEMA',
            text: livesMessage
        });

        try {
            const parents = await getParentsForStudents([studentId]);
            await Promise.all(parents.map(parent => sendUserNotification(parent, {
                subject: 'Изменение количества жизней у ребёнка',
                text: `${student.first_name}: ${livesMessage} Подробности доступны в родительском кабинете: ${FRONTEND_URL}/dashboard`
            })));
        } catch (parentNotifyError) {
            console.error('Не удалось уведомить родителей об изменении жизней:', parentNotifyError.message);
        }

        res.json({ success: true, lives });
    } catch (err) {
        console.error('Ошибка обновления жизней:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    }
});

// ОБНОВЛЕНИЕ ССЫЛКИ НА УРОК
app.post('/api/update-class-link', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Доступ только для преподавателя.' });
    const groupId = Number(req.body.groupId);
    const link = typeof req.body.link === 'string' ? req.body.link.trim() : '';
    if (!Number.isInteger(groupId) || groupId <= 0) return res.status(400).json({ error: 'Некорректная группа.' });
    if (link) {
        try {
            const parsed = new URL(link);
            if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Unsupported protocol');
        } catch {
            return res.status(400).json({ error: 'Введите корректную ссылку, начинающуюся с https:// или http://.' });
        }
    }
    try {
        const result = await pool.query(
            'UPDATE groups SET static_link = $1 WHERE id = $2 AND teacher_id = $3',
            [link || null, groupId, req.user.id]
        );
        if (result.rowCount === 0) return res.status(404).json({ error: 'Группа не найдена или не принадлежит вам.' });
        res.json({ success: true, message: 'Ссылка на занятие обновлена для группы!' });
    } catch (err) {
        console.error('Ошибка обновления ссылки:', err);
        res.status(500).json({ error: 'Ошибка сервера при обновлении ссылки' });
    }
});

// СОЗДАНИЕ ДЗ УЧИТЕЛЕМ
// ИСТОРИЯ ДОМАШНИХ ЗАДАНИЙ ПРЕПОДАВАТЕЛЯ
app.get('/api/teacher/homeworks', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') {
        return res.status(403).json({ error: 'Доступ только для преподавателя.' });
    }

    try {
        const result = await pool.query(`
            SELECT
                h.id,
                h.group_id,
                g.name AS group_name,
                h.title,
                h.description,
                h.deadline,
                h.file_url,
                COALESCE(
                    (
                        SELECT json_agg(
                            json_build_object(
                                'id', ha.id,
                                'file_url', ha.file_url,
                                'original_name', ha.original_name,
                                'mime_type', ha.mime_type,
                                'size_bytes', ha.size_bytes
                            ) ORDER BY ha.id
                        )
                        FROM homework_attachments ha
                        WHERE ha.homework_id = h.id
                    ),
                    CASE
                        WHEN h.file_url IS NULL THEN '[]'::json
                        ELSE json_build_array(json_build_object(
                            'id', NULL,
                            'file_url', h.file_url,
                            'original_name', regexp_replace(h.file_url, '^.*/', ''),
                            'mime_type', NULL,
                            'size_bytes', 0
                        ))
                    END
                ) AS attachments
            FROM homeworks h
            JOIN groups g ON g.id = h.group_id
            WHERE h.created_by = $1
              AND g.teacher_id = $1
            ORDER BY h.id DESC
        `, [req.user.id]);

        res.json(result.rows);
    } catch (err) {
        console.error('Ошибка получения истории домашних заданий:', err);
        res.status(500).json({ error: 'Не удалось загрузить историю заданий.' });
    }
});

// РЕДАКТИРОВАНИЕ ДОМАШНЕГО ЗАДАНИЯ ПРЕПОДАВАТЕЛЕМ
app.patch('/api/teacher/homeworks/:homeworkId', authenticateToken, handleMultipleUpload, async (req, res) => {
    if (req.user.role !== 'teacher') {
        await removeUploadedFiles(req.uploadedFiles);
        return res.status(403).json({ error: 'Доступ только для преподавателя.' });
    }

    const homeworkId = Number(req.params.homeworkId);
    const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
    const description = typeof req.body.description === 'string' ? req.body.description : '';
    const deadline = typeof req.body.deadline === 'string' && req.body.deadline.trim()
        ? req.body.deadline.trim()
        : null;
    const files = req.uploadedFiles || [];

    let removeAttachmentIds = [];
    try {
        const rawRemoveIds = req.body.removeAttachmentIds;
        if (typeof rawRemoveIds === 'string' && rawRemoveIds.trim()) {
            const parsed = JSON.parse(rawRemoveIds);
            if (!Array.isArray(parsed)) throw new Error('removeAttachmentIds must be an array');
            removeAttachmentIds = parsed.map(Number);
            if (removeAttachmentIds.some(id => !Number.isInteger(id) || id <= 0)) {
                throw new Error('Некорректный список вложений.');
            }
        }
    } catch (err) {
        await removeUploadedFiles(files);
        return res.status(400).json({ error: 'Некорректный список файлов для удаления.' });
    }

    if (!Number.isInteger(homeworkId) || homeworkId <= 0 || !title || title.length > 250) {
        await removeUploadedFiles(files);
        return res.status(400).json({ error: 'Укажите корректное название задания.' });
    }

    let client;
    let removedFiles = [];
    let groupId = null;
    let committed = false;
    try {
        client = await pool.connect();
        await client.query('BEGIN');

        const homeworkRes = await client.query(`
            SELECT h.id, h.group_id, g.name AS group_name
            FROM homeworks h
            JOIN groups g ON g.id = h.group_id
            WHERE h.id = $1
              AND h.created_by = $2
              AND g.teacher_id = $2
            FOR UPDATE OF h
        `, [homeworkId, req.user.id]);

        if (homeworkRes.rowCount === 0) {
            await client.query('ROLLBACK');
            await removeUploadedFiles(files);
            return res.status(404).json({ error: 'Задание не найдено или не принадлежит вам.' });
        }
        groupId = Number(homeworkRes.rows[0].group_id);

        if (removeAttachmentIds.length > 0) {
            const uniqueRemoveIds = [...new Set(removeAttachmentIds)];
            const removeRes = await client.query(`
                SELECT id, file_url
                FROM homework_attachments
                WHERE homework_id = $1 AND id = ANY($2::bigint[])
                FOR UPDATE
            `, [homeworkId, uniqueRemoveIds]);

            if (removeRes.rowCount !== uniqueRemoveIds.length) {
                await client.query('ROLLBACK');
                await removeUploadedFiles(files);
                return res.status(400).json({ error: 'Одно или несколько вложений не найдены в этом задании.' });
            }

            removedFiles = removeRes.rows.map(row => row.file_url);
            await client.query(
                'DELETE FROM homework_attachments WHERE homework_id = $1 AND id = ANY($2::bigint[])',
                [homeworkId, uniqueRemoveIds]
            );
        }

        const keptAttachmentsRes = await client.query(
            'SELECT COUNT(*)::int AS total FROM homework_attachments WHERE homework_id = $1',
            [homeworkId]
        );
        const finalAttachmentCount = Number(keptAttachmentsRes.rows[0]?.total || 0) + files.length;
        if (finalAttachmentCount > MAX_UPLOAD_FILES) {
            await client.query('ROLLBACK');
            await removeUploadedFiles(files);
            return res.status(400).json({
                error: `В задании может быть не более ${MAX_UPLOAD_FILES} файлов. Сначала удалите лишние вложения.`
            });
        }

        for (const file of files) {
            await client.query(`
                INSERT INTO homework_attachments
                    (homework_id, file_url, original_name, mime_type, size_bytes)
                VALUES ($1, $2, $3, $4, $5)
            `, [
                homeworkId,
                getUploadUrl(file),
                getSafeOriginalFileName(file.originalname),
                file.mimetype || null,
                Number(file.size || 0)
            ]);
        }

        await client.query(`
            UPDATE homeworks
            SET title = $1,
                description = $2,
                deadline = $3,
                file_url = (
                    SELECT ha.file_url
                    FROM homework_attachments ha
                    WHERE ha.homework_id = $4
                    ORDER BY ha.id
                    LIMIT 1
                )
            WHERE id = $4 AND created_by = $5
        `, [title, description || null, deadline, homeworkId, req.user.id]);

        await client.query('COMMIT');
        committed = true;

        for (const fileUrl of removedFiles) {
            await removeStoredUpload(fileUrl);
        }

        const studentsRes = await pool.query(`
            SELECT DISTINCT u.id, u.telegram_id, u.email, u.first_name
            FROM users u
            WHERE u.role = 'student'
              AND (
                EXISTS (SELECT 1 FROM student_groups sg WHERE sg.student_id = u.id AND sg.group_id = $1)
                OR (
                    NOT EXISTS (SELECT 1 FROM student_groups sg2 WHERE sg2.student_id = u.id)
                    AND u.group_id = $1
                )
              )
        `, [groupId]);
        let parents = [];
        try {
            parents = await getParentsForStudents(studentsRes.rows.map(student => student.id));
        } catch (parentLookupError) {
            console.error('Не удалось найти родителей для уведомления об обновлении задания:', parentLookupError.message);
        }
        const message = `Преподаватель обновил домашнее задание «${title}». Проверьте описание, вложения и срок сдачи в личном кабинете: ${FRONTEND_URL}/dashboard`;
        await Promise.all([
            ...studentsRes.rows.map(student => sendUserNotification(student, {
                subject: `Обновлено домашнее задание: ${title}`,
                text: message
            })),
            ...parents.map(parent => sendUserNotification(parent, {
                subject: `Обновлено домашнее задание: ${title}`,
                text: `В группе вашего ребёнка обновлено задание «${title}». Подробности доступны в родительском кабинете: ${FRONTEND_URL}/dashboard`
            }))
        ]);

        res.json({ success: true, message: 'Задание обновлено.' });
    } catch (err) {
        if (!committed) {
            if (client) {
                try { await client.query('ROLLBACK'); } catch (_) {}
            }
            await removeUploadedFiles(files);
        }
        console.error('Ошибка редактирования домашнего задания:', err);
        if (committed) {
            return res.status(200).json({
                success: true,
                message: 'Задание обновлено, но уведомления могли отправиться не всем пользователям.'
            });
        }
        res.status(500).json({ error: 'Не удалось обновить домашнее задание.' });
    } finally {
        if (client) client.release();
    }
});

// СОЗДАНИЕ ДЗ УЧИТЕЛЕМ
app.post('/api/homeworks/create', authenticateToken, handleMultipleUpload, async (req, res) => {
    const files = req.uploadedFiles || [];
    const { groupId, title, description, deadline } = req.body;
    const teacherId = req.user.id;

    if (req.user.role !== 'teacher') {
        await removeUploadedFiles(files);
        return res.status(403).json({ error: 'Доступ только для преподавателя.' });
    }

    const parsedGroupId = Number(groupId);
    const normalizedTitle = String(title || '').trim();
    if (!Number.isInteger(parsedGroupId) || parsedGroupId <= 0 || !normalizedTitle) {
        await removeUploadedFiles(files);
        return res.status(400).json({ error: 'Укажите группу и название задания.' });
    }

    let client;
    let committed = false;
    let homeworkId = null;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        const ownedGroup = await client.query(
            'SELECT id, name FROM groups WHERE id = $1 AND teacher_id = $2',
            [parsedGroupId, teacherId]
        );
        if (ownedGroup.rowCount === 0) {
            await client.query('ROLLBACK');
            await removeUploadedFiles(files);
            return res.status(404).json({ error: 'Группа не найдена или не принадлежит вам.' });
        }

        const firstFileUrl = getUploadUrl(files[0]);
        const homeworkRes = await client.query(`
            INSERT INTO homeworks (created_by, group_id, title, description, file_url, deadline)
            VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING id
        `, [teacherId, parsedGroupId, normalizedTitle, description || null, firstFileUrl, deadline || null]);
        homeworkId = Number(homeworkRes.rows[0].id);

        for (const file of files) {
            await client.query(`
                INSERT INTO homework_attachments
                    (homework_id, file_url, original_name, mime_type, size_bytes)
                VALUES ($1, $2, $3, $4, $5)
            `, [
                homeworkId,
                getUploadUrl(file),
                getSafeOriginalFileName(file.originalname),
                file.mimetype || null,
                Number(file.size || 0)
            ]);
        }

        await client.query('COMMIT');
        committed = true;

        const studentsRes = await pool.query(`
            SELECT DISTINCT u.id, u.telegram_id, u.email, u.first_name
            FROM users u
            WHERE u.role = 'student'
              AND (
                EXISTS (SELECT 1 FROM student_groups sg WHERE sg.student_id = u.id AND sg.group_id = $1)
                OR (
                  NOT EXISTS (SELECT 1 FROM student_groups sg2 WHERE sg2.student_id = u.id)
                  AND u.group_id = $1
                )
              )
        `, [parsedGroupId]);
        let parents = [];
        try {
            parents = await getParentsForStudents(studentsRes.rows.map(student => student.id));
        } catch (parentLookupError) {
            console.error('Не удалось найти родителей для уведомления о новом задании:', parentLookupError.message);
        }
        const message = `В группе «${ownedGroup.rows[0].name}» опубликовано новое домашнее задание: ${normalizedTitle}. Откройте личный кабинет, чтобы посмотреть описание, файлы и срок сдачи: ${FRONTEND_URL}/dashboard`;

        await Promise.all([
            ...studentsRes.rows.map(student => sendUserNotification(student, {
                subject: `Новое домашнее задание: ${normalizedTitle}`,
                text: message
            })),
            ...parents.map(parent => sendUserNotification(parent, {
                subject: `Новое домашнее задание: ${normalizedTitle}`,
                text: `В группе вашего ребёнка «${ownedGroup.rows[0].name}» опубликовано задание «${normalizedTitle}». Подробности доступны в родительском кабинете: ${FRONTEND_URL}/dashboard`
            }))
        ]);

        res.json({ success: true, homeworkId, message: 'Задание создано и отправлено ученикам группы!' });
    } catch (err) {
        if (!committed) {
            if (client) {
                try { await client.query('ROLLBACK'); } catch (_) {}
            }
            await removeUploadedFiles(files);
        }
        console.error('Ошибка создания домашнего задания:', err);
        if (committed) {
            return res.status(201).json({
                success: true,
                homeworkId,
                message: 'Задание создано, но уведомления могли отправиться не всем пользователям.'
            });
        }
        res.status(500).json({ error: 'Ошибка создания задания' });
    } finally {
        if (client) client.release();
    }
});

// МАТЕРИАЛЫ И ЗАПИСИ ЗАНЯТИЙ ДЛЯ ГРУПП
app.get('/api/teacher/groups/:groupId/materials', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Доступ только для преподавателя.' });
    const groupId = Number(req.params.groupId);
    if (!Number.isInteger(groupId) || groupId <= 0) return res.status(400).json({ error: 'Некорректная группа.' });
    try {
        const owned = await pool.query('SELECT 1 FROM groups WHERE id = $1 AND teacher_id = $2', [groupId, req.user.id]);
        if (owned.rowCount === 0) return res.status(404).json({ error: 'Группа не найдена или не принадлежит вам.' });
        const result = await pool.query('SELECT id, title, url, created_at FROM group_materials WHERE group_id = $1 ORDER BY created_at DESC, id DESC', [groupId]);
        res.json(result.rows);
    } catch (err) {
        console.error('Ошибка загрузки материалов группы:', err);
        res.status(500).json({ error: 'Ошибка загрузки материалов группы.' });
    }
});

app.post('/api/teacher/groups/:groupId/materials', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Доступ только для преподавателя.' });
    const groupId = Number(req.params.groupId);
    const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
    const url = typeof req.body.url === 'string' ? req.body.url.trim() : '';
    if (!Number.isInteger(groupId) || groupId <= 0 || !title || title.length > 160) {
        return res.status(400).json({ error: 'Укажите группу и название материала (до 160 символов).' });
    }
    try {
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Unsupported protocol');
    } catch {
        return res.status(400).json({ error: 'Вставьте действующую ссылку, начинающуюся с https:// или http://.' });
    }
    try {
        const owned = await pool.query('SELECT name FROM groups WHERE id = $1 AND teacher_id = $2', [groupId, req.user.id]);
        if (owned.rowCount === 0) return res.status(404).json({ error: 'Группа не найдена или не принадлежит вам.' });
        const result = await pool.query(
            'INSERT INTO group_materials (group_id, created_by, title, url) VALUES ($1, $2, $3, $4) RETURNING id, title, url, created_at',
            [groupId, req.user.id, title, url]
        );
        const students = await pool.query(`
            SELECT DISTINCT u.id, u.first_name, u.email, u.telegram_id
            FROM users u
            WHERE u.role = 'student' AND (
                EXISTS (SELECT 1 FROM student_groups sg WHERE sg.student_id = u.id AND sg.group_id = $1)
                OR (NOT EXISTS (SELECT 1 FROM student_groups sg2 WHERE sg2.student_id = u.id) AND u.group_id = $1)
            )
        `, [groupId]);
        let parents = [];
        try {
            parents = await getParentsForStudents(students.rows.map(student => student.id));
        } catch (parentLookupError) {
            console.error('Не удалось найти родителей для уведомления о новом материале:', parentLookupError.message);
        }
        await Promise.all([
            ...students.rows.map(student => sendUserNotification(student, {
                subject: `Новый материал: ${title}`,
                text: `В группе «${owned.rows[0].name}» появился новый материал: ${title}. Открыть личный кабинет: ${FRONTEND_URL}/dashboard`
            })),
            ...parents.map(parent => sendUserNotification(parent, {
                subject: `Новый материал: ${title}`,
                text: `В группе вашего ребёнка «${owned.rows[0].name}» появился новый материал: ${title}. Подробности доступны в родительском кабинете: ${FRONTEND_URL}/dashboard`
            }))
        ]);
        res.status(201).json({ success: true, material: result.rows[0] });
    } catch (err) {
        console.error('Ошибка добавления материала:', err);
        res.status(500).json({ error: 'Не удалось добавить материал.' });
    }
});

app.delete('/api/teacher/groups/:groupId/materials/:materialId', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Доступ только для преподавателя.' });
    const groupId = Number(req.params.groupId);
    const materialId = Number(req.params.materialId);
    if (!Number.isInteger(groupId) || !Number.isInteger(materialId) || groupId <= 0 || materialId <= 0) {
        return res.status(400).json({ error: 'Некорректная группа или материал.' });
    }
    try {
        const result = await pool.query(`
            DELETE FROM group_materials gm
            USING groups g
            WHERE gm.id = $1 AND gm.group_id = $2 AND g.id = gm.group_id AND g.teacher_id = $3
            RETURNING gm.id
        `, [materialId, groupId, req.user.id]);
        if (result.rowCount === 0) return res.status(404).json({ error: 'Материал не найден или группа не принадлежит вам.' });
        res.json({ success: true });
    } catch (err) {
        console.error('Ошибка удаления материала:', err);
        res.status(500).json({ error: 'Не удалось удалить материал.' });
    }
});

app.get('/api/student/materials', authenticateToken, async (req, res) => {
    if (req.user.role !== 'student') return res.status(403).json({ error: 'Доступ только для учеников.' });
    try {
        const result = await pool.query(`
            SELECT gm.id, gm.title, gm.url, gm.created_at, gm.group_id, g.name AS group_name
            FROM group_materials gm
            JOIN groups g ON g.id = gm.group_id
            WHERE EXISTS (
                SELECT 1 FROM student_groups sg
                WHERE sg.student_id = $1 AND sg.group_id = gm.group_id
            ) OR (
                NOT EXISTS (SELECT 1 FROM student_groups sg2 WHERE sg2.student_id = $1)
                AND gm.group_id = (SELECT group_id FROM users WHERE id = $1)
            )
            ORDER BY gm.created_at DESC, gm.id DESC
        `, [req.user.id]);
        res.json(result.rows);
    } catch (err) {
        console.error('Ошибка получения материалов ученика:', err);
        res.status(500).json({ error: 'Не удалось загрузить материалы.' });
    }
});

// ГРУППЫ УЧЕНИКА
app.get('/api/student/groups', authenticateToken, async (req, res) => {
    if (req.user.role !== 'student') {
        return res.status(403).json({ error: 'Доступ только для учеников' });
    }

    try {
        const result = await pool.query(`
            SELECT
                g.id,
                g.name,
                g.static_link,
                g.teacher_id
            FROM student_groups sg
            JOIN groups g ON g.id = sg.group_id
            WHERE sg.student_id = $1

            UNION

            SELECT
                g.id,
                g.name,
                g.static_link,
                g.teacher_id
            FROM users u
            JOIN groups g ON g.id = u.group_id
            WHERE u.id = $1
              AND u.group_id IS NOT NULL
              AND NOT EXISTS (
                  SELECT 1
                  FROM student_groups sg
                  WHERE sg.student_id = u.id
              )

            ORDER BY name
        `, [req.user.id]);

        res.json(result.rows);
    } catch (err) {
        console.error('Ошибка при получении групп ученика:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    }
});

// СПИСОК ЗАДАЧ УЧЕНИКА ДЛЯ САЙТА
app.get('/api/student/homeworks', authenticateToken, async (req, res) => {
    if (req.user.role !== 'student') {
        return res.status(403).json({ error: 'Доступ только для учеников' });
    }

    const studentId = req.user.id;

    try {
        const hwRes = await pool.query(`
            SELECT
                h.id AS homework_id,
                h.title,
                h.description,
                h.file_url AS teacher_file,
                COALESCE(
                    (
                        SELECT json_agg(
                            json_build_object(
                                'id', ha.id,
                                'file_url', ha.file_url,
                                'original_name', ha.original_name,
                                'mime_type', ha.mime_type,
                                'size_bytes', ha.size_bytes
                            ) ORDER BY ha.id
                        )
                        FROM homework_attachments ha
                        WHERE ha.homework_id = h.id
                    ),
                    CASE
                        WHEN h.file_url IS NULL THEN '[]'::json
                        ELSE json_build_array(json_build_object(
                            'id', NULL,
                            'file_url', h.file_url,
                            'original_name', regexp_replace(h.file_url, '^.*/', ''),
                            'mime_type', NULL,
                            'size_bytes', 0
                        ))
                    END
                ) AS teacher_files,
                h.deadline,
                h.group_id,
                g.name AS group_name,

                s.status,
                s.submission_link,
                s.submission_file_url AS student_file,
                COALESCE(
                    (
                        SELECT json_agg(
                            json_build_object(
                                'id', sa.id,
                                'file_url', sa.file_url,
                                'original_name', sa.original_name,
                                'mime_type', sa.mime_type,
                                'size_bytes', sa.size_bytes
                            ) ORDER BY sa.id
                        )
                        FROM submission_attachments sa
                        WHERE sa.homework_id = h.id AND sa.student_id = $1
                    ),
                    CASE
                        WHEN s.submission_file_url IS NULL THEN '[]'::json
                        ELSE json_build_array(json_build_object(
                            'id', NULL,
                            'file_url', s.submission_file_url,
                            'original_name', regexp_replace(s.submission_file_url, '^.*/', ''),
                            'mime_type', NULL,
                            'size_bytes', 0
                        ))
                    END
                ) AS student_files,
                s.feedback

            FROM homeworks h

            JOIN groups g
              ON g.id = h.group_id

            LEFT JOIN submissions s
              ON h.id = s.homework_id
             AND s.student_id = $1

            WHERE
                EXISTS (
                    SELECT 1
                    FROM student_groups sg
                    WHERE sg.student_id = $1
                      AND sg.group_id = h.group_id
                )

                OR

                (
                    NOT EXISTS (
                        SELECT 1
                        FROM student_groups sg2
                        WHERE sg2.student_id = $1
                    )
                    AND h.group_id = (
                        SELECT group_id
                        FROM users
                        WHERE id = $1
                    )
                )

            ORDER BY h.id DESC
        `, [studentId]);

        res.json(hwRes.rows);

    } catch (err) {
        console.error('Ошибка при получении заданий студента:', err);
        res.status(500).json({ error: 'Ошибка сервера' });
    }
});

// СДАЧА РЕШЕНИЯ УЧЕНИКОМ
app.post('/api/submissions/submit', authenticateToken, handleMultipleUpload, async (req, res) => {
    const files = req.uploadedFiles || [];
    if (req.user.role !== 'student') {
        await removeUploadedFiles(files);
        return res.status(403).json({ error: 'Доступ только для учеников' });
    }

    const homeworkId = Number(req.body.homeworkId);
    const link = typeof req.body.link === 'string' ? req.body.link.trim() : '';
    const studentId = req.user.id;
    const firstFileUrl = getUploadUrl(files[0]);

    if (!Number.isInteger(homeworkId) || homeworkId <= 0) {
        await removeUploadedFiles(files);
        return res.status(400).json({ error: 'Некорректное домашнее задание.' });
    }

    if (!link && files.length === 0) {
        await removeUploadedFiles(files);
        return res.status(400).json({ error: 'Добавьте ссылку или хотя бы один файл.' });
    }

    let homeworkCheck;
    try {
        homeworkCheck = await pool.query(`
            SELECT h.id, h.title, h.created_by, g.teacher_id
            FROM homeworks h
            JOIN groups g ON g.id = h.group_id
            WHERE h.id = $1
              AND (
                  EXISTS (
                      SELECT 1
                      FROM student_groups sg
                      WHERE sg.student_id = $2
                        AND sg.group_id = h.group_id
                  )
                  OR (
                      NOT EXISTS (
                          SELECT 1
                          FROM student_groups sg2
                          WHERE sg2.student_id = $2
                      )
                      AND h.group_id = (
                          SELECT group_id
                          FROM users
                          WHERE id = $2
                      )
                  )
              )
            LIMIT 1
        `, [homeworkId, studentId]);
    } catch (err) {
        await removeUploadedFiles(files);
        console.error('Ошибка проверки доступа к домашнему заданию:', err);
        return res.status(500).json({ error: 'Не удалось проверить доступ к заданию.' });
    }

    if (homeworkCheck.rowCount === 0) {
        await removeUploadedFiles(files);
        return res.status(403).json({ error: 'У вас нет доступа к этому домашнему заданию.' });
    }

    let client;
    let oldFiles = [];
    let committed = false;
    try {
        client = await pool.connect();
        await client.query('BEGIN');

        const previousFilesRes = await client.query(`
            SELECT file_url
            FROM submission_attachments
            WHERE homework_id = $1 AND student_id = $2
            FOR UPDATE
        `, [homeworkId, studentId]);
        oldFiles = previousFilesRes.rows.map(row => row.file_url);

        await client.query(`
            INSERT INTO submissions (homework_id, student_id, submission_link, submission_file_url, status)
            VALUES ($1, $2, $3, $4, 'submitted')
            ON CONFLICT (homework_id, student_id)
            DO UPDATE SET
                submission_link = EXCLUDED.submission_link,
                submission_file_url = EXCLUDED.submission_file_url,
                status = 'submitted',
                feedback = NULL,
                updated_at = CURRENT_TIMESTAMP
        `, [homeworkId, studentId, link || null, firstFileUrl]);

        await client.query(
            'DELETE FROM submission_attachments WHERE homework_id = $1 AND student_id = $2',
            [homeworkId, studentId]
        );

        for (const file of files) {
            await client.query(`
                INSERT INTO submission_attachments
                    (homework_id, student_id, file_url, original_name, mime_type, size_bytes)
                VALUES ($1, $2, $3, $4, $5, $6)
            `, [
                homeworkId,
                studentId,
                getUploadUrl(file),
                getSafeOriginalFileName(file.originalname),
                file.mimetype || null,
                Number(file.size || 0)
            ]);
        }

        await client.query('COMMIT');
        committed = true;

        for (const oldFileUrl of oldFiles) {
            await removeStoredUpload(oldFileUrl);
        }

        const studentRes = await pool.query(
            'SELECT id, first_name FROM users WHERE id = $1',
            [studentId]
        );
        const teacherRes = await pool.query(
            'SELECT id, telegram_id, email FROM users WHERE id = $1',
            [homeworkCheck.rows[0].created_by]
        );
        const studentName = studentRes.rows[0]?.first_name || 'Ученик';
        const teacher = teacherRes.rows[0];
        if (teacher) {
            await sendUserNotification(teacher, {
                subject: `Новое решение: ${homeworkCheck.rows[0].title}`,
                text: `${studentName} отправил(а) решение домашнего задания «${homeworkCheck.rows[0].title}». Откройте личный кабинет для проверки: ${FRONTEND_URL}/dashboard`
            });
        }

        try {
            const parents = await getParentsForStudents([studentId]);
            await Promise.all(parents.map(parent => sendUserNotification(parent, {
                subject: 'Домашнее задание отправлено',
                text: `Ученик ${studentName} отправил решение домашнего задания «${homeworkCheck.rows[0].title}». Статус доступен в родительском кабинете: ${FRONTEND_URL}/dashboard`
            })));
        } catch (parentNotifyError) {
            console.error('Не удалось уведомить родителей об отправке решения:', parentNotifyError.message);
        }

        res.json({ success: true, filesCount: files.length });
    } catch (err) {
        if (!committed) {
            if (client) {
                try { await client.query('ROLLBACK'); } catch (_) {}
            }
            await removeUploadedFiles(files);
        }
        console.error('Ошибка отправки решения:', err);
        if (committed) {
            return res.status(200).json({
                success: true,
                filesCount: files.length,
                message: 'Решение сохранено, но уведомления могли отправиться не всем адресатам.'
            });
        }
        res.status(500).json({ error: 'Ошибка отправки решения' });
    } finally {
        if (client) client.release();
    }
});

// ПРОВЕРКА ДЗ УЧИТЕЛЕМ + СПИСАНИЕ ЖИЗНИ ПРИ ОТКЛОНЕНИИ
app.post('/api/homework/review', authenticateToken, async (req, res) => {
    if (req.user.role !== 'teacher') {
        return res.status(403).json({ error: 'Доступ запрещен' });
    }

    const studentId = Number(req.body.studentId);
    const homeworkId = Number(req.body.homeworkId);
    const status = req.body.status;
    const feedback = typeof req.body.feedback === 'string' ? req.body.feedback.trim() : '';

    if (!Number.isInteger(studentId) || studentId <= 0 || !Number.isInteger(homeworkId) || homeworkId <= 0) {
        return res.status(400).json({ error: 'Некорректный ученик или домашнее задание.' });
    }

    if (!['checked', 'rejected'].includes(status)) {
        return res.status(400).json({ error: 'Некорректный статус проверки.' });
    }

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const accessRes = await client.query(`
            SELECT
                s.status AS old_status,
                u.telegram_id,
                u.email,
                u.first_name,
                u.lives
            FROM submissions s
            JOIN homeworks h
              ON h.id = s.homework_id
            JOIN groups g
              ON g.id = h.group_id
            JOIN users u
              ON u.id = s.student_id
            WHERE s.homework_id = $1
              AND s.student_id = $2
              AND h.created_by = $3
              AND (
                  EXISTS (
                      SELECT 1
                      FROM student_groups sg
                      WHERE sg.student_id = $2
                        AND sg.group_id = h.group_id
                  )
                  OR (
                      NOT EXISTS (
                          SELECT 1
                          FROM student_groups sg2
                          WHERE sg2.student_id = $2
                      )
                      AND u.group_id = h.group_id
                  )
              )
            FOR UPDATE
            LIMIT 1
        `, [homeworkId, studentId, req.user.id]);

        if (accessRes.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'Вы не можете проверять эту работу.' });
        }

        const submission = accessRes.rows[0];
        const previousStatus = submission.old_status;

        await client.query(`
            UPDATE submissions
            SET status = $1,
                feedback = $2,
                updated_at = CURRENT_TIMESTAMP
            WHERE homework_id = $3
              AND student_id = $4
        `, [status, feedback || null, homeworkId, studentId]);

        let livesRemaining = Number(submission.lives ?? 4);
        const shouldDeductLife = status === 'rejected' && previousStatus !== 'rejected';

        if (shouldDeductLife) {
            const lifeRes = await client.query(`
                UPDATE users
                SET lives = GREATEST(COALESCE(lives, 4) - 1, 0)
                WHERE id = $1
                RETURNING lives
            `, [studentId]);

            livesRemaining = Number(lifeRes.rows[0]?.lives ?? 0);
        }

        await client.query('COMMIT');

        let messageText = status === 'checked'
            ? 'Ваше домашнее задание проверено и принято.'
            : shouldDeductLife
                ? `Домашнее задание отклонено. Списана 1 жизнь. Осталось жизней: ${livesRemaining}.`
                : `Работа отклонена. Осталось жизней: ${livesRemaining}.`;
        if (feedback) messageText += `\n\nКомментарий преподавателя: ${feedback}`;
        await sendUserNotification({
            id: studentId,
            telegram_id: submission.telegram_id,
            email: submission.email
        }, {
            subject: status === 'checked' ? 'Домашнее задание принято' : 'Комментарий к домашнему заданию',
            text: messageText
        });

        try {
            const parents = await getParentsForStudents([studentId]);
            await Promise.all(parents.map(parent => sendUserNotification(parent, {
                subject: status === 'checked' ? 'Домашнее задание принято' : 'Домашнее задание требует исправления',
                text: `Работа ученика проверена. ${messageText} Подробности доступны в родительском кабинете: ${FRONTEND_URL}/dashboard`
            })));
        } catch (parentNotifyError) {
            console.error('Не удалось уведомить родителей о проверке работы:', parentNotifyError.message);
        }

        res.json({
            success: true,
            status,
            lives: livesRemaining,
            lifeDeducted: shouldDeductLife
        });
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch (_) {}

        console.error('Ошибка при проверке домашней работы:', err);
        res.status(500).json({ error: 'Ошибка сервера при проверке домашки' });
    } finally {
        client.release();
    }
});

if (process.env.NODE_ENV !== 'test') {
    const PORT = process.env.PORT || 5000;
    app.listen(PORT, () => {
        console.log(`🚀 Сервер запущен на порту ${PORT}`);
    });
}

module.exports = { app, pool };