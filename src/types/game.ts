export type GameMode = 'shiritori' | 'guess' | 'half';
export type PlayerRole = 'host' | 'guest';
export type TimerOption = 60 | 90 | 0; // 0 = unlimited
export type SplitOrientation = 'vertical' | 'horizontal'; // vertical = left/right, horizontal = top/bottom

export interface Point {
  x: number;
  y: number;
}

export interface Stroke {
  id: string;
  color: string;
  size: number;
  isEraser: boolean;
  points: Point[];
}

export interface PlayerInfo {
  role: PlayerRole;
  name: string;
  avatarColor: string;
  ready: boolean;
}

export interface RoomSettings {
  mode: GameMode;
  timerSeconds: TimerOption;
  shiritoriTurns: number; // e.g., 4, 6, 8, 10
  guessRounds: number; // e.g., 2, 4, 6
  halfOrientation: SplitOrientation;
}

export interface ShiritoriEntry {
  turnIndex: number;
  drawer: PlayerRole;
  drawerName: string;
  word: string; // Secret hiragana word written by drawer (revealed at end)
  imageDataUrl: string; // Compact image data URL of the drawing
  timedOut?: boolean;
}

export interface GuessLogItem {
  id: string;
  sender: PlayerRole;
  senderName: string;
  text: string;
  correct: boolean;
  timestamp: number;
}

export interface GuessRoundRecord {
  roundIndex: number;
  drawer: PlayerRole;
  drawerName: string;
  prompt: string;
  solved: boolean;
  solverName?: string;
  imageDataUrl: string;
}

export interface HalfArtworkRecord {
  theme: string;
  orientation: SplitOrientation;
  hostName: string;
  guestName: string;
  hostSide: 'first' | 'second'; // first = left/top, second = right/bottom
  firstHalfDataUrl: string;
  secondHalfDataUrl: string;
  combinedDataUrl: string;
}

export type TransportKind = 'p2p' | 'relay' | 'local';
export type ConnectionStatus = 'idle' | 'connecting' | 'waiting' | 'connected' | 'reconnecting' | 'disconnected' | 'error';

export type NetMessage =
  | { type: 'PRESENCE'; clientId: string; name: string; avatarColor: string; createdRoom: boolean }
  | { type: 'HELLO'; name: string; role: PlayerRole; avatarColor: string }
  | { type: 'ROOM_SYNC'; host: PlayerInfo; guest: PlayerInfo | null; settings: RoomSettings }
  | { type: 'SETTINGS_UPDATE'; settings: RoomSettings }
  | { type: 'START_GAME'; settings: RoomSettings; seed: number; firstWord?: string; halfTheme?: string; hostSide?: 'first' | 'second' }
  | { type: 'RETURN_LOBBY' }
  // Drawing streaming (used in Guess live view)
  | { type: 'STROKE_BEGIN'; stroke: Stroke; scope: string }
  | { type: 'STROKE_APPEND'; strokeId: string; points: Point[]; scope: string }
  | { type: 'STROKE_END'; strokeId: string; scope: string }
  | { type: 'CANVAS_UNDO'; strokeId: string; scope: string }
  | { type: 'CANVAS_CLEAR'; scope: string }
  // Shiritori
  | { type: 'SHIRITORI_SUBMIT'; entry: ShiritoriEntry }
  | { type: 'SHIRITORI_FINISH' }
  // Guess
  | { type: 'GUESS_PROMPT_CHOSEN'; prompt: string; reading: string; aliases: string[]; roundIndex: number }
  | { type: 'GUESS_HINT'; hintText: string }
  | { type: 'GUESS_ATTEMPT'; item: GuessLogItem }
  | { type: 'GUESS_SOLVED'; roundIndex: number; prompt: string; drawer: PlayerRole; drawerName: string; solverName: string }
  | { type: 'GUESS_TIMEOUT'; roundIndex: number; prompt: string; drawer: PlayerRole; drawerName: string }
  | { type: 'GUESS_NEXT_ROUND'; nextRoundIndex: number }
  // Half-and-Half
  | { type: 'HALF_THEME_SET'; theme: string; orientation: SplitOrientation; hostSide: 'first' | 'second' }
  | { type: 'HALF_SUBMIT'; roundNum: number; role: PlayerRole; side: 'first' | 'second'; imageDataUrl: string }
  | { type: 'HALF_REMATCH'; theme: string; orientation: SplitOrientation; hostSide: 'first' | 'second' }
  | { type: 'PING'; ts: number }
  | { type: 'PONG'; ts: number };
