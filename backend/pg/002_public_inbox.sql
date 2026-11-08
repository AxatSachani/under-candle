-- Messages from the public website: newsletter sign-ups and the contact form. No IP
-- addresses are stored; abuse is limited per IP in Redis (fixed windows that expire).

CREATE TABLE newsletter_subscribers (
    email_lower text PRIMARY KEY,
    email       text NOT NULL,
    source      text NOT NULL DEFAULT '',
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE contact_messages (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name       text NOT NULL,
    email      text NOT NULL,
    company    text NOT NULL DEFAULT '',
    topic      text NOT NULL,
    message    text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX contact_messages_created ON contact_messages (created_at);
