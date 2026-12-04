ALTER TABLE models
    ADD COLUMN input_modalities JSONB NOT NULL DEFAULT '["text"]'::jsonb,
    ADD COLUMN reasoning JSONB,
    ADD COLUMN context_window INTEGER CHECK (context_window > 0),
    ADD COLUMN max_output_tokens INTEGER CHECK (max_output_tokens > 0);
