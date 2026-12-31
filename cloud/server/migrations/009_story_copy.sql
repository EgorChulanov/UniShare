-- The four seeded stories in the app's voice: informal "ты", "лента" for the first tab, no
-- officialese. Only the seeded rows change, and only while they still carry the seeded title,
-- so a story edited by hand keeps its text.

update stories set
    title = 'Пароли никому',
    subtitle = 'Даже если очень просят',
    body = 'Мы не просим пароли, коды из СМС и данные карт. Тиммейту они тоже не нужны. Сообщения с ними в чат не уйдут.'
where id = '10000000-0000-4000-8000-000000000001' and title = 'Безопасная игра';

update stories set
    title = 'Как тут знакомятся',
    subtitle = 'Лайк, ответный лайк, чат',
    body = 'Лайкни анкету в ленте. Если тебя лайкнут в ответ, откроется чат, а бот напишет об этом в Telegram или ВКонтакте.',
    cta_title = 'В ленту'
where id = '10000000-0000-4000-8000-000000000002' and title = 'Как работает мэтч';

update stories set
    title = 'Добавь игры',
    subtitle = 'Лента подбирается по ним',
    body = 'Мы показываем тех, у кого с тобой общие игры и платформы. Пустую анкету сравнить не с чем.',
    cta_title = 'Добавить игры',
    symbol = 'gamecontroller.fill'
where id = '10000000-0000-4000-8000-000000000003' and title = 'Заполните анкету';

update stories set
    title = 'Telegram и ВКонтакте',
    subtitle = 'Один профиль на оба',
    body = 'Привяжи второй мессенджер в настройках: чаты и мэтчи будут одни и те же, откуда бы ты ни зашёл.'
where id = '10000000-0000-4000-8000-000000000004' and title = 'Один аккаунт везде';

update stories set
    title = 'Passwords stay with you',
    subtitle = 'Even if someone asks nicely',
    body = 'We never ask for passwords, SMS codes or card details. A teammate does not need them either. Messages that contain them are not sent.'
where id = '20000000-0000-4000-8000-000000000001' and title = 'Play Safely';

update stories set
    title = 'How people meet here',
    subtitle = 'A like, a like back, a chat',
    body = 'Like a profile in the feed. If they like you back, a chat opens and the bot tells you in Telegram or VK.',
    cta_title = 'Open the feed'
where id = '20000000-0000-4000-8000-000000000002' and title = 'How Matching Works';

update stories set
    title = 'Add your games',
    subtitle = 'The feed is built from them',
    body = 'We show you players who share games and platforms with you. An empty profile has nothing to compare.',
    cta_title = 'Add games',
    symbol = 'gamecontroller.fill'
where id = '20000000-0000-4000-8000-000000000003' and title = 'Complete Your Profile';

update stories set
    title = 'Telegram and VK',
    subtitle = 'One profile for both',
    body = 'Link the second messenger in Settings: your chats and matches are the same wherever you sign in.'
where id = '20000000-0000-4000-8000-000000000004' and title = 'One Account Everywhere';
