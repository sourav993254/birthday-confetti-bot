# Contributing to Birthday Confetti Bot

Thank you for considering contributing to Birthday Confetti Bot! 🎂

## How to Contribute

### Reporting Bugs

1. Check if the bug has already been reported in [Issues](../../issues)
2. If not, create a new issue with:
   - Clear description of the bug
   - Steps to reproduce
   - Expected vs actual behavior
   - Console error logs (if any)
   - Node.js version (`node -v`)

### Suggesting Features

1. Open a new issue with the `enhancement` label
2. Describe the feature and why it would be useful
3. If possible, include implementation ideas

### Submitting Pull Requests

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Make your changes
4. Test thoroughly
5. Commit with clear messages (`git commit -m 'Add amazing feature'`)
6. Push to your branch (`git push origin feature/amazing-feature`)
7. Open a Pull Request

## Development Setup

```bash
# Clone your fork
git clone https://github.com/sourav993254/birthday-confetti-bot.git
cd birthday-confetti-bot

# Install dependencies
npm install

# Copy config template
cp config.example.json config.json

# Edit config.json with your test bot credentials
# Then run the bot
npm start
```

## Code Style

- Use consistent indentation (2 spaces)
- Add comments for complex logic
- Keep functions focused and small
- Handle errors gracefully
- Log important events with appropriate prefixes (✅, ❌, ⚠️, 💀)

## Testing Checklist

Before submitting a PR, please test:

- [ ] Bot starts without errors
- [ ] Commands register successfully
- [ ] `/birthday set` works with all timezones
- [ ] `/birthday edit` preserves existing data correctly
- [ ] `/birthday upcoming` shows correct countdown
- [ ] Birthday announcements fire at correct time
- [ ] Role assignment/removal works
- [ ] Graceful shutdown saves data

## Questions?

Open an issue with the `question` label and we'll help you out!
