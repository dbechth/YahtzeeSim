-- Distinguishes virtual rolls from camera/manual physical-dice games for strategy comparison.
ALTER TABLE game_actions
ADD COLUMN dice_input_mode TEXT NOT NULL DEFAULT 'Virtual'
CHECK (dice_input_mode IN ('Virtual', 'Physical'));
