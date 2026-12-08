import './vendor/chessboard-element.js';
import { Chess } from './vendor/chess.js';

const board = document.getElementById('board');
const highlightStyleEl = document.getElementById('boardHighlightStyle');
const statusEl = document.getElementById('statusText');
const moveListEl = document.getElementById('moveList');
const sdkBadgeEl = document.getElementById('sdkBadge');
const engineBadgeEl = document.getElementById('engineBadge');
const aiThinkingEl = document.getElementById('aiThinking');
const turnBadgeEl = document.getElementById('turnBadge');
const playerLabelEl = document.getElementById('playerLabel');
const aiLabelEl = document.getElementById('aiLabel');
const capturedWhiteEl = document.getElementById('capturedByWhite');
const capturedBlackEl = document.getElementById('capturedByBlack');
const difficultyEl = document.getElementById('difficulty');
const playerSideEl = document.getElementById('playerSide');
const promoModalEl = document.getElementById('promoModal');

const PIECE_UNICODE = {
  wp: '♙', wn: '♘', wb: '♗', wr: '♖', wq: '♕', wk: '♔',
  bp: '♟', bn: '♞', bb: '♝', br: '♜', bq: '♛', bk: '♚',
};

const chess = new Chess();
let playerColor = 'w';
let resigned = false;
let pendingPromo = null;
let selectedSquare = null;
let suppressBoardClickUntil = 0;
 let resultRecorded = false;

function resolveDiscordClientId(params) {
  if (params.get('client_id')) return params.get('client_id');
  if (window.location.hostname.endsWith('.discordsays.com')) {
    return window.location.hostname.split('.')[0];
  }
  return '';
}

async function initDiscordSDK() {
  const params = new URLSearchParams(window.location.search);
  if (!params.has('frame_id')) {
    sdkBadgeEl.textContent = 'Web Mode';
    return;
  }
  try {
    const clientId = resolveDiscordClientId(params);
    const { DiscordSDK } = await import('./discord-sdk.js');
    const sdk = new DiscordSDK(clientId);
    await sdk.ready();
    sdkBadgeEl.textContent = 'Discord Activity';
    sdkBadgeEl.className = 'badge badge-ok';
  } catch (err) {
    console.warn('Discord SDK init skipped:', err);
    sdkBadgeEl.textContent = 'Embedded Mode';
  }
}

class StockfishEngine {
  constructor() {
    this.worker = null;
    this.ready = false;
    this.pendingResolve = null;
  }

  async init() {
    try {
      this.worker = new Worker('./stockfish.js');
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Stockfish init timeout')), 8000);
        this.worker.onerror = (err) => {
          clearTimeout(timer);
          reject(err);
        };
        this.worker.onmessage = (e) => {
          const line = String(e.data || '');
          if (line === 'uciok') {
            this.worker.postMessage('isready');
          } else if (line === 'readyok') {
            clearTimeout(timer);
            this.ready = true;
            resolve();
          } else if (line.startsWith('bestmove ') && this.pendingResolve) {
            const mv = line.split(' ')[1];
            const cb = this.pendingResolve;
            this.pendingResolve = null;
            cb(mv);
          }
        };
        this.worker.postMessage('uci');
      });
      engineBadgeEl.textContent = 'Stockfish UCI';
      engineBadgeEl.className = 'badge badge-ok';
    } catch (err) {
      console.warn('Stockfish unavailable, using random legal fallback:', err);
      this.worker = null;
      this.ready = false;
      engineBadgeEl.textContent = 'Fallback Engine';
      engineBadgeEl.className = 'badge badge-info';
    }
  }

  randomLegalMove() {
    const moves = chess.moves({ verbose: true });
    if (moves.length === 0) return null;
    const pick = moves[Math.floor(Math.random() * moves.length)];
    return { from: pick.from, to: pick.to, promotion: pick.promotion };
  }

  async bestMove(fen, skill) {
    if (!this.worker || !this.ready) {
      return this.randomLegalMove();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingResolve = null;
        resolve(this.randomLegalMove());
      }, 5000);
      this.pendingResolve = (uci) => {
        clearTimeout(timer);
        if (!uci || uci === '(none)') {
          resolve(this.randomLegalMove());
          return;
        }
        resolve({
          from: uci.slice(0, 2),
          to: uci.slice(2, 4),
          promotion: uci[4] || undefined,
        });
      };
      this.worker.postMessage(`setoption name Skill Level value ${skill}`);
      this.worker.postMessage(`position fen ${fen}`);
      const movetime = 250 + skill * 35;
      this.worker.postMessage(`go movetime ${movetime}`);
    });
  }
}

const engine = new StockfishEngine();

function highlightSquares(squares) {
  if (!squares.length) {
    highlightStyleEl.textContent = '';
    return;
  }
  highlightStyleEl.textContent = squares
    .map((sq) => `chess-board::part(${sq}) { box-shadow: inset 0 0 0 4px rgba(246, 246, 105, 0.85); }`)
    .join('\n');
}

function executeMove(source, target, promotion) {
  if (resigned || chess.isGameOver() || chess.turn() !== playerColor) return false;

  const piece = chess.get(source);
  if (!piece || piece.color !== playerColor) return false;

  const isPromo =
    (piece.color === 'w' && piece.type === 'p' && target[1] === '8') ||
    (piece.color === 'b' && piece.type === 'p' && target[1] === '1');

  if (isPromo && !promotion) {
    const probe = chess.moves({ square: source, verbose: true })
      .find((move) => move.to === target && move.promotion);
    if (!probe) return false;
    pendingPromo = { from: source, to: target };
    promoModalEl.hidden = false;
    return true;
  }

  try {
    const move = chess.move({ from: source, to: target, promotion });
    if (!move) return false;
  } catch {
    return false;
  }

  selectedSquare = null;
  highlightSquares([]);
  updateUI();
  if (!chess.isGameOver()) triggerAIMove();
  return true;
}

function recordChessResult(result) {
  if (resultRecorded) return;
  resultRecorded = true;

  const params = new URLSearchParams(window.location.search);
  const guildId = params.get('guild_id') || '';
  const userId = params.get('user_id') || '';
  const apiUrl = params.get('api_url') || '';

  if (!guildId || !userId || !apiUrl) return;

  fetch(apiUrl, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
      guild_id: guildId,
      user_id: userId,
      result,
      skill: parseInt(difficultyEl.value, 10) || 10,
    }),
  }).catch((err) => console.warn('Gagal menyimpan hasil catur:', err));
}

function updateUI() {
  board.setPosition(chess.fen());

  const history = chess.history({ verbose: true });
  moveListEl.innerHTML = '';
  const capW = [];
  const capB = [];
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (m.captured) {
      const symbol = PIECE_UNICODE[(m.color === 'w' ? 'b' : 'w') + m.captured];
      if (m.color === 'w') capW.push(symbol);
      else capB.push(symbol);
    }
  }
  capturedWhiteEl.textContent = capW.join('');
  capturedBlackEl.textContent = capB.join('');

  for (let i = 0; i < history.length; i += 2) {
    const num = document.createElement('div');
    num.className = 'move-num';
    num.textContent = `${i / 2 + 1}.`;
    const wMv = document.createElement('div');
    wMv.textContent = history[i]?.san || '';
    const bMv = document.createElement('div');
    bMv.textContent = history[i + 1]?.san || '';
    moveListEl.append(num, wMv, bMv);
  }
  moveListEl.scrollTop = moveListEl.scrollHeight;

  if (history.length > 0) {
    const last = history[history.length - 1];
    highlightSquares([last.from, last.to]);
  } else {
    highlightSquares([]);
  }

  if (resigned) {
    statusEl.textContent = 'You resigned. Stockfish wins!';
    turnBadgeEl.classList.remove('active');
    turnBadgeEl.textContent = 'Game Over';
    recordChessResult('loss');
    return;
  }

  if (chess.isGameOver()) {
    turnBadgeEl.classList.remove('active');
    turnBadgeEl.textContent = 'Game Over';
    if (chess.isCheckmate()) {
      const winner = chess.turn() === 'w' ? 'b' : 'w';
      statusEl.textContent = winner === playerColor ? 'Checkmate! You win!' : 'Checkmate! Stockfish wins!';
      recordChessResult(winner === playerColor ? 'win' : 'loss');
    } else if (chess.isStalemate()) {
      statusEl.textContent = 'Draw by stalemate.';
      recordChessResult('draw');
    } else if (chess.isThreefoldRepetition()) {
      statusEl.textContent = 'Draw by threefold repetition.';
      recordChessResult('draw');
    } else if (chess.isInsufficientMaterial()) {
      statusEl.textContent = 'Draw by insufficient material.';
      recordChessResult('draw');
    } else {
      statusEl.textContent = 'Draw.';
      recordChessResult('draw');
    }
    return;
  }

  const isMyTurn = chess.turn() === playerColor;
  turnBadgeEl.classList.toggle('active', isMyTurn);
  turnBadgeEl.textContent = isMyTurn ? 'Your Turn' : 'Stockfish Turn';
  const sideText = chess.turn() === 'w' ? 'White' : 'Black';
  statusEl.textContent = chess.inCheck() ? `${sideText} is in check!` : `${sideText} to move.`;
}

board.addEventListener('drag-start', (e) => {
  suppressBoardClickUntil = Date.now() + 500;
  const { piece } = e.detail;
  if (resigned || chess.isGameOver() || chess.turn() !== playerColor) {
    e.preventDefault();
    return;
  }
  if (!piece.startsWith(playerColor)) {
    e.preventDefault();
    return;
  }
  const legal = chess.moves({ square: e.detail.source, verbose: true }).map((m) => m.to);
  highlightSquares([e.detail.source, ...legal]);
});

board.addEventListener('drop', (e) => {
  suppressBoardClickUntil = Date.now() + 500;
  const { source, target, piece, setAction } = e.detail;
  if (source === target) {
    setAction('snapback');
    updateUI();
    return;
  }

  const isPromo =
    (piece === 'wP' && target[1] === '8') ||
    (piece === 'bP' && target[1] === '1');

  if (isPromo) {
    const probe = chess.moves({ square: source, verbose: true }).find((m) => m.to === target && m.promotion);
    if (!probe) {
      setAction('snapback');
      updateUI();
      return;
    }
    pendingPromo = { from: source, to: target };
    promoModalEl.hidden = false;
    setAction('snapback');
    return;
  }

  try {
    const move = chess.move({ from: source, to: target });
    if (!move) {
      setAction('snapback');
      updateUI();
      return;
    }
  } catch {
    setAction('snapback');
    updateUI();
    return;
  }

  updateUI();
  if (!chess.isGameOver()) {
    triggerAIMove();
  }
});

board.addEventListener('snap-end', () => {
  board.setPosition(chess.fen());
});

board.addEventListener('click', (e) => {
  if (Date.now() < suppressBoardClickUntil) return;

  const squareEl = e.composedPath()
    .find((node) => node instanceof HTMLElement && node.dataset?.square);
  if (!squareEl) return;

  const square = squareEl.dataset.square;
  if (resigned || chess.isGameOver() || chess.turn() !== playerColor) return;

  if (!selectedSquare) {
    const piece = chess.get(square);
    if (!piece || piece.color !== playerColor) return;
    selectedSquare = square;
    const legal = chess.moves({ square, verbose: true }).map((move) => move.to);
    highlightSquares([square, ...legal]);
    return;
  }

  if (selectedSquare === square) {
    selectedSquare = null;
    highlightSquares([]);
    return;
  }

  if (!executeMove(selectedSquare, square)) {
    const piece = chess.get(square);
    if (piece && piece.color === playerColor) {
      selectedSquare = square;
      const legal = chess.moves({ square, verbose: true }).map((move) => move.to);
      highlightSquares([square, ...legal]);
    } else {
      selectedSquare = null;
      highlightSquares([]);
    }
  }
});

async function triggerAIMove() {
  if (resigned || chess.isGameOver() || chess.turn() === playerColor) return;
  aiThinkingEl.hidden = false;
  const skill = parseInt(difficultyEl.value, 10) || 10;
  const mv = await engine.bestMove(chess.fen(), skill);
  aiThinkingEl.hidden = true;
  if (mv && !resigned && chess.turn() !== playerColor) {
    try {
      chess.move(mv);
    } catch {
      const fallback = engine.randomLegalMove();
      if (fallback) chess.move(fallback);
    }
  }
  updateUI();
}

function startNewGame() {
  chess.reset();
  resigned = false;
  pendingPromo = null;
  resultRecorded = false;
  promoModalEl.hidden = true;
  playerColor = playerSideEl.value;
  board.orientation = playerColor === 'w' ? 'white' : 'black';
  playerLabelEl.textContent = `You (${playerColor === 'w' ? 'White' : 'Black'})`;
  aiLabelEl.textContent = `Stockfish (${playerColor === 'w' ? 'Black' : 'White'})`;
  updateUI();
  if (playerColor === 'b') {
    triggerAIMove();
  }
}

document.getElementById('newGameBtn').addEventListener('click', startNewGame);
document.getElementById('flipBtn').addEventListener('click', () => {
  board.flip();
});
document.getElementById('undoBtn').addEventListener('click', () => {
  if (resigned || chess.turn() !== playerColor) return;
  chess.undo();
  chess.undo();
  updateUI();
});
document.getElementById('resignBtn').addEventListener('click', () => {
  if (resigned || chess.isGameOver()) return;
  resigned = true;
  updateUI();
});
playerSideEl.addEventListener('change', startNewGame);

promoModalEl.querySelectorAll('.promo-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (!pendingPromo) return;
    const { from, to } = pendingPromo;
    pendingPromo = null;
    promoModalEl.hidden = true;
    try {
      chess.move({ from, to, promotion: btn.dataset.piece });
      updateUI();
      if (!chess.isGameOver()) {
        triggerAIMove();
      }
    } catch {
      updateUI();
    }
  });
});

updateUI();
initDiscordSDK();
engine.init();
