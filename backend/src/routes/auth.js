import { Router } from 'express';
import bcrypt from 'bcrypt';
import pool from '../db/connection.js';
import { signToken } from '../middleware/auth.js';

const router = Router();

router.post('/l', async (req, res) => {
  try {
    const { u: username, p: password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'username and password are required' });
    }

    const [rows] = await pool.execute(
      'SELECT id, username, password_hash FROM users WHERE username = ?',
      [username]
    );
    if (rows.length === 0) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const user = rows[0];
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const publicUser = { id: user.id, username: user.username };
    res.json({ success: true, user: publicUser, token: signToken(publicUser) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Login failed' });
  }
});

export default router;
