const {
  Client,
  GatewayIntentBits,
  SlashCommandBuilder,
  Routes,
  ActivityType,
  Events,
  MessageFlags,
  PermissionFlagsBits,
  REST,
} = require("discord.js");
const cron = require("node-cron");
const fs = require("fs");
const fsPromises = require("fs").promises;
const path = require("path");
const config = require("./config.json");

// Validate config
if (!config.token || !config.clientId) {
  console.error("❌ Missing required config values (token, clientId) in config.json");
  process.exit(1);
}

// ---------------- GLOBAL STATE ----------------
let birthdays = {};
let serverConfigs = {};
const saveLocks = new Map();
let birthdayCheckerJob = null;

// ---------------- FILES ----------------
const BIRTHDAYS_FILE = path.resolve(__dirname, "./birthdays.json");
const SERVERS_FILE = path.resolve(__dirname, "./servers.json");

// ---------------- DISCORD CLIENT ----------------
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});

// ---------------- STATUS ROTATION ----------------
const statuses = [
  "🎂 Managing birthdays",
  "📅 /birthday set",
  "✏️ /birthday edit",
  "🌍 Global timezones",
  "🎉 Celebrating members",
];
let statusIndex = 0;

// ---------------- DATA MANAGEMENT ----------------

/**
 * Recover temp files BEFORE loading data to prevent data loss
 */
const recoverTempFiles = async () => {
  const files = [
    { main: BIRTHDAYS_FILE, tmp: `${BIRTHDAYS_FILE}.tmp` },
    { main: SERVERS_FILE, tmp: `${SERVERS_FILE}.tmp` },
  ];

  for (const { main, tmp } of files) {
    try {
      if (fs.existsSync(tmp)) {
        const tmpStats = fs.statSync(tmp);
        const mainExists = fs.existsSync(main);

        // Validate tmp file is not empty and is valid JSON
        if (tmpStats.size > 2) {
          try {
            const tmpContent = fs.readFileSync(tmp, "utf8");
            JSON.parse(tmpContent); // Validate JSON

            // If main doesn't exist or tmp is newer/larger, recover from tmp
            if (!mainExists) {
              await fsPromises.rename(tmp, main);
              console.log(`✅ Recovered data from ${tmp} (main missing)`);
            } else {
              // Prefer tmp if main is corrupted
              try {
                JSON.parse(fs.readFileSync(main, "utf8"));
                // Main is valid, just clean up tmp
                await fsPromises.unlink(tmp);
              } catch {
                // Main is corrupted, use tmp
                await fsPromises.rename(tmp, main);
                console.log(`✅ Recovered data from ${tmp} (main corrupted)`);
              }
            }
          } catch {
            // tmp is invalid JSON, just delete it
            await fsPromises.unlink(tmp);
            console.log(`🗑️ Removed corrupted temp file: ${tmp}`);
          }
        } else {
          // tmp is empty/tiny, remove it
          await fsPromises.unlink(tmp);
        }
      }
    } catch (err) {
      console.error(`Failed to process ${tmp}:`, err);
    }
  }
};

/**
 * Load JSON data safely without using require()
 */
const loadData = (filePath) => {
  if (!fs.existsSync(filePath)) {
    // Create empty file if it doesn't exist
    fs.writeFileSync(filePath, "{}", "utf8");
    return {};
  }
  try {
    const content = fs.readFileSync(filePath, "utf8");
    if (!content || content.trim().length === 0) {
      return {};
    }
    return JSON.parse(content);
  } catch (err) {
    console.error(`Failed to load ${filePath}:`, err);
    // Attempt recovery from backup
    const backupPath = `${filePath}.backup`;
    if (fs.existsSync(backupPath)) {
      try {
        const backup = JSON.parse(fs.readFileSync(backupPath, "utf8"));
        console.log(`✅ Recovered from backup: ${backupPath}`);
        return backup;
      } catch {
        console.error(`Backup also corrupted: ${backupPath}`);
      }
    }
    return {};
  }
};

/**
 * Atomic save with queue to prevent race conditions
 * Uses .tmp file + rename for atomicity
 */
const saveData = async (filePath, data) => {
  // Get or create lock for this file
  if (!saveLocks.has(filePath)) {
    saveLocks.set(filePath, Promise.resolve());
  }

  // Chain this save operation after any pending ones
  const previousSave = saveLocks.get(filePath);

  const savePromise = previousSave.then(async () => {
    const tempPath = `${filePath}.tmp`;
    const backupPath = `${filePath}.backup`;

    try {
      const jsonData = JSON.stringify(data, null, 2);

      // Validate data before writing
      JSON.parse(jsonData);

      // Write to temp file first
      await fsPromises.writeFile(tempPath, jsonData, "utf8");

      // Create backup of current file if it exists
      if (fs.existsSync(filePath)) {
        try {
          await fsPromises.copyFile(filePath, backupPath);
        } catch (backupErr) {
          console.warn(`Could not create backup:`, backupErr);
        }
      }

      // Atomic rename (this is atomic on most filesystems)
      await fsPromises.rename(tempPath, filePath);
    } catch (err) {
      console.error(`Error saving ${filePath}:`, err);
      // Clean up temp file if it exists
      try {
        if (fs.existsSync(tempPath)) {
          await fsPromises.unlink(tempPath);
        }
      } catch {}
      throw err;
    }
  });

  saveLocks.set(
    filePath,
    savePromise.catch(() => {}),
  ); // Don't let errors break the chain
  return savePromise;
};

// ---------------- TIMEZONE & DATE LOGIC ----------------

const TIMEZONES = [
  { name: "🇮🇳 India (Asia/Kolkata)", value: "Asia/Kolkata" },
  { name: "🇧🇩 Bangladesh (Asia/Dhaka)", value: "Asia/Dhaka" },
  { name: "🇵🇰 Pakistan (Asia/Karachi)", value: "Asia/Karachi" },
  { name: "🇯🇵 Japan (Asia/Tokyo)", value: "Asia/Tokyo" },
  { name: "🇨🇳 China (Asia/Shanghai)", value: "Asia/Shanghai" },
  { name: "🇰🇷 South Korea (Asia/Seoul)", value: "Asia/Seoul" },
  { name: "🇮🇩 Indonesia (Asia/Jakarta)", value: "Asia/Jakarta" },
  { name: "🇦🇪 UAE (Asia/Dubai)", value: "Asia/Dubai" },
  { name: "🇬🇧 UK (Europe/London)", value: "Europe/London" },
  { name: "🇫🇷 France (Europe/Paris)", value: "Europe/Paris" },
  { name: "🇩🇪 Germany (Europe/Berlin)", value: "Europe/Berlin" },
  { name: "🇮🇹 Italy (Europe/Rome)", value: "Europe/Rome" },
  { name: "🇪🇸 Spain (Europe/Madrid)", value: "Europe/Madrid" },
  { name: "🇳🇱 Netherlands (Europe/Amsterdam)", value: "Europe/Amsterdam" },
  { name: "🇺🇸 USA East (New York)", value: "America/New_York" },
  { name: "🇺🇸 USA Central (Chicago)", value: "America/Chicago" },
  { name: "🇺🇸 USA West (Los Angeles)", value: "America/Los_Angeles" },
  { name: "🇨🇦 Canada (Toronto)", value: "America/Toronto" },
  { name: "🇲🇽 Mexico (Mexico City)", value: "America/Mexico_City" },
  { name: "🇧🇷 Brazil (São Paulo)", value: "America/Sao_Paulo" },
  {
    name: "🇦🇷 Argentina (Buenos Aires)",
    value: "America/Argentina/Buenos_Aires",
  },
  { name: "🇦🇺 Australia (Sydney)", value: "Australia/Sydney" },
  { name: "🇳🇿 New Zealand (Auckland)", value: "Pacific/Auckland" },
  { name: "🇸🇬 Singapore", value: "Asia/Singapore" },
  { name: "🌍 UTC", value: "UTC" },
];

const TIMEZONE_VALUES = new Set(TIMEZONES.map((tz) => tz.value));

/**
 * Validate timezone - accepts dropdown values AND any valid IANA timezone
 * This prevents silent birthday skips for valid timezones from legacy/migrated data
 */
const isValidTimezone = (timezone) => {
  if (!timezone) return false;

  // Fast path: check if it's in our dropdown list
  if (TIMEZONE_VALUES.has(timezone)) return true;

  // Slow path: try to construct Intl.DateTimeFormat to validate IANA timezone
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
};

const isLeapYear = (year) => {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
};

/**
 * Get current date in user's timezone using Intl.DateTimeFormat
 * This is the CORRECT way to handle timezone-safe date logic
 * Returns null if timezone is invalid to prevent silent failures
 */
const getUserCurrentDate = (timezone) => {
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
    });

    const parts = formatter.formatToParts(new Date());
    const partsMap = {};
    for (const part of parts) {
      partsMap[part.type] = part.value;
    }

    return {
      year: parseInt(partsMap.year, 10),
      month: parseInt(partsMap.month, 10),
      day: parseInt(partsMap.day, 10),
    };
  } catch (e) {
    console.error(`⚠️ CRITICAL: Timezone error for ${timezone}:`, e);
    console.error(`⚠️ This will cause incorrect birthday detection. User needs to re-set timezone.`);
    // Return null to signal the error rather than silently using UTC
    return null;
  }
};

/**
 * Calculate age accurately on the birthday day
 */
const getAge = (
  birthYear,
  birthMonth,
  birthDay,
  currentYear,
  currentMonth,
  currentDay,
) => {
  if (!birthYear || birthYear <= 0) return null;

  let age = currentYear - birthYear;

  // Handle Feb 29 birthdays
  let effectiveBirthDay = birthDay;
  if (birthMonth === 2 && birthDay === 29 && !isLeapYear(currentYear)) {
    effectiveBirthDay = 28;
  }

  // Check if birthday hasn't occurred yet this year
  if (
    currentMonth < birthMonth ||
    (currentMonth === birthMonth && currentDay < effectiveBirthDay)
  ) {
    age--;
  }

  return age >= 0 ? age : null;
};

/**
 * Check if today is the user's birthday in their timezone
 * Handles Feb 29 birthdays correctly
 * Returns false if timezone is invalid
 */
const isTodayBirthday = (birthMonth, birthDay, timezone) => {
  const currentDate = getUserCurrentDate(timezone);
  if (!currentDate) {
    console.error(`Cannot check birthday - timezone ${timezone} failed`);
    return false;
  }

  const { year: currentYear, month: currentMonth, day: currentDay } = currentDate;

  // Direct match
  if (birthMonth === currentMonth && birthDay === currentDay) {
    return true;
  }

  // Feb 29 birthday on non-leap year → celebrate on Feb 28
  if (birthMonth === 2 && birthDay === 29 && !isLeapYear(currentYear)) {
    if (currentMonth === 2 && currentDay === 28) {
      return true;
    }
  }

  return false;
};

/**
 * Check if birthday has already passed this year in user's timezone
 * Used for catch-up logic when bot was offline
 */
const isBirthdayPastThisYear = (birthMonth, birthDay, timezone) => {
  const currentDate = getUserCurrentDate(timezone);
  if (!currentDate) return false;

  const { year, month, day } = currentDate;
  let effectiveDay = birthDay;
  if (birthMonth === 2 && birthDay === 29 && !isLeapYear(year)) {
    effectiveDay = 28;
  }
  return month > birthMonth || (month === birthMonth && day > effectiveDay);
};

/**
 * Calculate days until next birthday for sorting
 * Uses UTC dates to avoid DST issues
 */
const getDaysUntilBirthday = (birthMonth, birthDay, timezone) => {
  const currentDate = getUserCurrentDate(timezone);
  if (!currentDate) {
    console.error(`Cannot calculate days until birthday - timezone ${timezone} failed`);
    return 999; // Safe default: puts at end of sort order
  }

  const { year: currentYear, month: currentMonth, day: currentDay } = currentDate;

  // Determine effective birthday day for this year
  let effectiveDay = birthDay;
  if (birthMonth === 2 && birthDay === 29 && !isLeapYear(currentYear)) {
    effectiveDay = 28;
  }

  // Use UTC to avoid DST edge cases
  const today = Date.UTC(currentYear, currentMonth - 1, currentDay);
  let birthdayThisYear = Date.UTC(currentYear, birthMonth - 1, effectiveDay);

  // If birthday has passed this year, calculate for next year
  if (birthdayThisYear < today) {
    const nextYear = currentYear + 1;
    effectiveDay = birthDay;
    if (birthMonth === 2 && birthDay === 29 && !isLeapYear(nextYear)) {
      effectiveDay = 28;
    }
    birthdayThisYear = Date.UTC(nextYear, birthMonth - 1, effectiveDay);
  }

  const diffTime = birthdayThisYear - today;
  const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));

  return diffDays;
};

// ---------------- COMMAND DEFINITIONS ----------------

const commands = [
  new SlashCommandBuilder()
    .setName("help")
    .setDescription("Show all available commands"),

  new SlashCommandBuilder()
    .setName("birthday")
    .setDescription("Manage birthdays")
    .addSubcommand((sc) =>
      sc
        .setName("setup")
        .setDescription("Configure birthday channel/role (Admin only)")
        .addChannelOption((o) =>
          o
            .setName("channel")
            .setDescription("Announcement channel")
            .setRequired(true),
        )
        .addRoleOption((o) =>
          o.setName("role").setDescription("Birthday role").setRequired(false),
        ),
    )
    .addSubcommand((sc) =>
      sc.setName("config").setDescription("View server config (Admin only)"),
    )
    .addSubcommand((sc) =>
      sc.setName("upcoming").setDescription("Show upcoming birthdays"),
    )
    .addSubcommand((sc) =>
      sc
        .setName("set")
        .setDescription("Set your birthday")
        .addIntegerOption((o) =>
          o
            .setName("day")
            .setDescription("Day of birth")
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(31),
        )
        .addIntegerOption((o) =>
          o
            .setName("month")
            .setDescription("Month of birth")
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(12),
        )
        .addStringOption((o) =>
          o
            .setName("timezone")
            .setDescription("Your timezone")
            .setRequired(true)
            .addChoices(...TIMEZONES),
        )
        .addIntegerOption((o) =>
          o
            .setName("year")
            .setDescription("Birth year (optional, for age display)")
            .setMinValue(1900)
            .setMaxValue(new Date().getFullYear()),
        ),
    )
    .addSubcommand((sc) =>
      sc.setName("view").setDescription("View your birthday"),
    )
    .addSubcommand((sc) =>
      sc
        .setName("edit")
        .setDescription("Edit your birthday (must be set first)")
        .addIntegerOption((o) =>
          o
            .setName("day")
            .setDescription("New day")
            .setMinValue(1)
            .setMaxValue(31),
        )
        .addIntegerOption((o) =>
          o
            .setName("month")
            .setDescription("New month")
            .setMinValue(1)
            .setMaxValue(12),
        )
        .addStringOption((o) =>
          o
            .setName("timezone")
            .setDescription("New timezone")
            .addChoices(...TIMEZONES),
        )
        .addIntegerOption((o) =>
          o
            .setName("year")
            .setDescription("New birth year")
            .setMinValue(1900)
            .setMaxValue(new Date().getFullYear()),
        ),
    )
    .addSubcommand((sc) =>
      sc.setName("remove").setDescription("Remove your birthday"),
    ),
].map((c) => c.toJSON());

const rest = new REST({ version: "10" }).setToken(config.token);

// ---------------- COMMAND HANDLER ----------------

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  // Guild-only check
  if (!interaction.guildId || !interaction.guild) {
    return interaction.reply({
      content: "❌ This bot only works in servers.",
      flags: MessageFlags.Ephemeral,
    });
  }

  const guildId = interaction.guildId;
  const userId = interaction.user.id;

  // Initialize guild data if not exists
  if (!birthdays[guildId]) {
    birthdays[guildId] = {};
  }

  // --- HELP ---
  if (interaction.commandName === "help") {
    return interaction.reply({
      content: `📚 **Birthday Bot Commands**

**👤 User Commands:**
\`/birthday set\` - Set your birthday (day, month, timezone required)
\`/birthday edit\` - Update your existing birthday
\`/birthday view\` - View your saved birthday
\`/birthday remove\` - Delete your birthday data

**🛡️ Admin Commands:**
\`/birthday setup\` - Configure announcement channel & role
\`/birthday config\` - View current server configuration
\`/birthday upcoming\` - View upcoming birthdays

\`/help\` - Show this help message`,
      flags: MessageFlags.Ephemeral,
    });
  }

  if (interaction.commandName !== "birthday") return;

  const sub = interaction.options.getSubcommand();

  // --- SETUP (Admin) ---
  if (sub === "setup") {
    if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
      return interaction.reply({
        content: "❌ You need **Manage Server** permission.",
        flags: MessageFlags.Ephemeral,
      });
    }

    const channel = interaction.options.getChannel("channel");
    const role = interaction.options.getRole("role");
    const botMember = interaction.guild.members.me;

    // Validate channel permissions (ViewChannel + SendMessages)
    const channelPerms = channel.permissionsFor(botMember);

    if (!channelPerms?.has(PermissionFlagsBits.ViewChannel)) {
      return interaction.reply({
        content: `❌ I cannot view ${channel}. Please grant me **View Channel** permission.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (!channelPerms?.has(PermissionFlagsBits.SendMessages)) {
      return interaction.reply({
        content: `❌ I cannot send messages in ${channel}. Please grant me **Send Messages** permission.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    // Validate role permissions if role is provided
    if (role) {
      if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
        return interaction.reply({
          content:
            "❌ I need **Manage Roles** permission to assign birthday roles.",
          flags: MessageFlags.Ephemeral,
        });
      }

      if (role.position >= botMember.roles.highest.position) {
        return interaction.reply({
          content: `❌ The role ${role} is higher than or equal to my highest role. I cannot assign it. Please move my role above the birthday role.`,
          flags: MessageFlags.Ephemeral,
        });
      }

      if (role.managed) {
        return interaction.reply({
          content: `❌ The role ${role} is managed by an integration and cannot be assigned manually.`,
          flags: MessageFlags.Ephemeral,
        });
      }
    }

    serverConfigs[guildId] = {
      channelId: channel.id,
      roleId: role ? role.id : null,
    };
    await saveData(SERVERS_FILE, serverConfigs);

    return interaction.reply({
      content: `✅ **Setup Complete!**
📢 Announcements: ${channel}
🎉 Birthday Role: ${role ? role : "None"}`,
      flags: MessageFlags.Ephemeral,
    });
  }

  // --- CONFIG (Admin) ---
  if (sub === "config") {
    if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
      return interaction.reply({
        content: "❌ You need **Manage Server** permission.",
        flags: MessageFlags.Ephemeral,
      });
    }

    const cfg = serverConfigs[guildId];
    if (!cfg || !cfg.channelId) {
      return interaction.reply({
        content:
          "ℹ️ No configuration found. Use `/birthday setup` to configure.",
        flags: MessageFlags.Ephemeral,
      });
    }

    return interaction.reply({
      content: `⚙️ **Server Configuration**
📢 Channel: <#${cfg.channelId}>
🎉 Role: ${cfg.roleId ? `<@&${cfg.roleId}>` : "None"}`,
      flags: MessageFlags.Ephemeral,
    });
  }

  // --- UPCOMING ---
  if (sub === "upcoming") {
    const hasModPerms = interaction.member.permissions.has(
      PermissionFlagsBits.ManageMessages,
    );
    const hasModerationPerms = interaction.member.permissions.has(
      PermissionFlagsBits.ModerateMembers,
    );
    const hasAdminPerms = interaction.member.permissions.has(
      PermissionFlagsBits.Administrator,
    );
    const hasManageGuildPerms = interaction.member.permissions.has(
      PermissionFlagsBits.ManageGuild,
    );

    if (!hasModPerms && !hasModerationPerms && !hasAdminPerms && !hasManageGuildPerms) {
      return interaction.reply({
        content: "❌ You need **Moderator** or **Admin** permissions to use this command.",
        flags: MessageFlags.Ephemeral,
      });
    }

    const guildData = birthdays[guildId];
    if (!guildData || Object.keys(guildData).length === 0) {
      return interaction.reply({
        content: "📅 No birthdays registered yet.",
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const entries = [];

    for (const uid of Object.keys(guildData)) {
      const data = guildData[uid];
      if (!isValidTimezone(data.timezone)) continue;

      const daysUntil = getDaysUntilBirthday(
        data.month,
        data.day,
        data.timezone,
      );
      const currentDate = getUserCurrentDate(data.timezone);
      if (!currentDate) continue; // Skip if timezone failed

      const { year: currentYear, month: currentMonth, day: currentDay } = currentDate;

      // Calculate age they will turn on their next birthday
      // Robust approach: determine the exact year of the next birthday, then calculate age
      let nextAge = null;
      if (data.year) {
        // Determine which year the next birthday falls in
        let nextBirthdayYear = currentYear;

        // Check if birthday has already passed this year
        let effectiveBirthDay = data.day;
        if (data.month === 2 && data.day === 29 && !isLeapYear(currentYear)) {
          effectiveBirthDay = 28;
        }

        const birthdayPassedThisYear =
          currentMonth > data.month ||
          (currentMonth === data.month && currentDay > effectiveBirthDay);

        if (birthdayPassedThisYear) {
          nextBirthdayYear = currentYear + 1;
        }

        // Age is simply: next birthday year - birth year
        nextAge = nextBirthdayYear - data.year;
      }

      entries.push({
        userId: uid,
        daysUntil,
        day: data.day,
        month: data.month,
        nextAge,
      });
    }

    // Sort by days until birthday
    entries.sort((a, b) => a.daysUntil - b.daysUntil);

    // Fetch only top 10 members
    const top10 = entries.slice(0, 10);
    if (top10.length === 0) {
      return interaction.editReply("📅 No valid birthdays found.");
    }

    // Batch fetch members (max 100 per request)
    const memberIds = top10.map((e) => e.userId);
    const members = await interaction.guild.members
      .fetch({ user: memberIds })
      .catch(() => new Map());

    const lines = [];
    for (const entry of top10) {
      const member = members.get(entry.userId);
      const displayName = member ? member.displayName : "Unknown User";

      let status = "";
      if (entry.daysUntil === 0) {
        status = "🎂 **TODAY!**";
      } else if (entry.daysUntil === 1) {
        status = "⏰ Tomorrow";
      } else {
        status = `📅 In ${entry.daysUntil} days`;
      }

      const ageStr = entry.nextAge ? ` (turning ${entry.nextAge})` : "";
      const dateStr = `${entry.day}/${entry.month}`;

      lines.push(`• **${displayName}** — ${dateStr}${ageStr} ${status}`);
    }

    return interaction.editReply({
      content: `📅 **Upcoming Birthdays**\n\n${lines.join("\n")}`,
    });
  }

  // --- REMOVE ---
  if (sub === "remove") {
    if (!birthdays[guildId][userId]) {
      return interaction.reply({
        content: "❌ You don't have a birthday registered.",
        flags: MessageFlags.Ephemeral,
      });
    }

    delete birthdays[guildId][userId];
    await saveData(BIRTHDAYS_FILE, birthdays);

    return interaction.reply({
      content: "🗑️ Your birthday has been removed.",
      flags: MessageFlags.Ephemeral,
    });
  }

  // --- VIEW ---
  if (sub === "view") {
    const data = birthdays[guildId][userId];
    if (!data) {
      return interaction.reply({
        content: "❌ You haven't set your birthday yet. Use `/birthday set`.",
        flags: MessageFlags.Ephemeral,
      });
    }

    if (!isValidTimezone(data.timezone)) {
      return interaction.reply({
        content:
          "❌ Your timezone is invalid. Please use `/birthday edit` to fix it.",
        flags: MessageFlags.Ephemeral,
      });
    }

    const currentDate = getUserCurrentDate(data.timezone);
    if (!currentDate) {
      return interaction.reply({
        content: "❌ Your timezone data is corrupted. Please use `/birthday edit` to fix it.",
        flags: MessageFlags.Ephemeral,
      });
    }

    const { year: curYear, month: curMonth, day: curDay } = currentDate;
    const age = getAge(
      data.year,
      data.month,
      data.day,
      curYear,
      curMonth,
      curDay,
    );
    const daysUntil = getDaysUntilBirthday(data.month, data.day, data.timezone);

    let countdown = "";
    if (daysUntil === 0) {
      countdown = "🎂 **It's your birthday TODAY!**";
    } else if (daysUntil === 1) {
      countdown = "⏰ Your birthday is **tomorrow**!";
    } else {
      countdown = `📆 ${daysUntil} days until your birthday`;
    }

    return interaction.reply({
      content: `🎂 **Your Birthday**
📅 Date: ${data.day}/${data.month}${data.year ? `/${data.year}` : ""}
${age !== null ? `🎉 Current Age: **${age}**\n` : ""}🌍 Timezone: ${data.timezone}
${countdown}`,
      flags: MessageFlags.Ephemeral,
    });
  }

  // --- SET ---
  if (sub === "set") {
    const day = interaction.options.getInteger("day");
    const month = interaction.options.getInteger("month");
    const timezone = interaction.options.getString("timezone");
    const year = interaction.options.getInteger("year");

    // All required fields must be provided
    if (!day || !month || !timezone) {
      return interaction.reply({
        content: "❌ Day, month, and timezone are all required.",
        flags: MessageFlags.Ephemeral,
      });
    }

    if (!isValidTimezone(timezone)) {
      return interaction.reply({
        content: "❌ Invalid timezone selected.",
        flags: MessageFlags.Ephemeral,
      });
    }

    // Validate date (allow Feb 29 for leap year birthdays)
    // Use current year or next leap year for Feb 29 validation
    const currentYear = new Date().getFullYear();
    const validationYear = month === 2 && day === 29 
      ? (isLeapYear(currentYear) ? currentYear : currentYear + (4 - (currentYear % 4)))
      : currentYear;
    const daysInMonth = new Date(validationYear, month, 0).getDate();
    if (day > daysInMonth) {
      return interaction.reply({
        content: `❌ Invalid date. Month ${month} has only ${daysInMonth} days.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    // Validate birth year if provided
    if (year) {
      if (month === 2 && day === 29 && !isLeapYear(year)) {
        return interaction.reply({
          content: `❌ February 29, ${year} is not a valid date (not a leap year).`,
          flags: MessageFlags.Ephemeral,
        });
      }
    }

    birthdays[guildId][userId] = {
      day,
      month,
      year: year || null,
      timezone,
      lastAnnounced: 0,
      roleAddedByBot: false,
    };
    await saveData(BIRTHDAYS_FILE, birthdays);

    return interaction.reply({
      content: `✅ **Birthday Saved!**
📅 ${day}/${month}${year ? `/${year}` : ""}
🌍 ${timezone}`,
      flags: MessageFlags.Ephemeral,
    });
  }

  // --- EDIT ---
  if (sub === "edit") {
    const existing = birthdays[guildId][userId];
    if (!existing) {
      return interaction.reply({
        content:
          "❌ You haven't set a birthday yet. Use `/birthday set` first.",
        flags: MessageFlags.Ephemeral,
      });
    }

    const newDay = interaction.options.getInteger("day");
    const newMonth = interaction.options.getInteger("month");
    const newTimezone = interaction.options.getString("timezone");
    const newYear = interaction.options.getInteger("year");

    // Check if anything was provided (getInteger returns null if not provided)
    const hasNewDay = newDay !== null;
    const hasNewMonth = newMonth !== null;
    const hasNewTimezone = newTimezone !== null;
    const hasNewYear = newYear !== null;

    if (!hasNewDay && !hasNewMonth && !hasNewTimezone && !hasNewYear) {
      return interaction.reply({
        content: "❌ Please provide at least one field to update.",
        flags: MessageFlags.Ephemeral,
      });
    }

    const day = hasNewDay ? newDay : existing.day;
    const month = hasNewMonth ? newMonth : existing.month;
    const timezone = hasNewTimezone ? newTimezone : existing.timezone;
    const year = hasNewYear ? newYear : existing.year;

    if (!isValidTimezone(timezone)) {
      return interaction.reply({
        content: "❌ Invalid timezone.",
        flags: MessageFlags.Ephemeral,
      });
    }

    // Validate date
    const currentYear = new Date().getFullYear();
    const validationYear = month === 2 && day === 29 
      ? (isLeapYear(currentYear) ? currentYear : currentYear + (4 - (currentYear % 4)))
      : currentYear;
    const daysInMonth = new Date(validationYear, month, 0).getDate();
    if (day > daysInMonth) {
      return interaction.reply({
        content: `❌ Invalid date. Month ${month} has only ${daysInMonth} days.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    // Validate birth year if provided (Feb 29 must be a leap year)
    if (year && month === 2 && day === 29 && !isLeapYear(year)) {
      return interaction.reply({
        content: `❌ February 29, ${year} is not a valid date (not a leap year).`,
        flags: MessageFlags.Ephemeral,
      });
    }

    // Check if birth date changed (reset announcement tracking)
    const dateChanged = existing.day !== day || existing.month !== month;

    birthdays[guildId][userId] = {
      day,
      month,
      year,
      timezone,
      lastAnnounced: dateChanged ? 0 : existing.lastAnnounced,
      roleAddedByBot: existing.roleAddedByBot,
    };
    await saveData(BIRTHDAYS_FILE, birthdays);

    return interaction.reply({
      content: `✅ **Birthday Updated!**
📅 ${day}/${month}${year ? `/${year}` : ""}
🌍 ${timezone}`,
      flags: MessageFlags.Ephemeral,
    });
  }
});

// ---------------- BIRTHDAY CHECKER ----------------

const checkBirthdays = async () => {
  try {
    console.log(`[${new Date().toISOString()}] Running birthday check...`);

    // FIX #3: Track changes globally - only save once at the end per file
    let birthdaysChanged = false;
    let serverConfigsChanged = false;
    const guildsToCleanup = [];

    for (const guildId of Object.keys(serverConfigs)) {
      const guildConfig = serverConfigs[guildId];
      if (!guildConfig || !guildConfig.channelId) continue;

      const guildBirthdays = birthdays[guildId];
      if (!guildBirthdays || Object.keys(guildBirthdays).length === 0) continue;

      // FIX #2: Use cache instead of REST fetch
      const guild = client.guilds.cache.get(guildId);
      if (!guild) {
        // Guild not in cache - bot was removed or guild deleted
        // Mark for cleanup AFTER the loop to avoid modifying during iteration
        console.log(`Guild ${guildId} not in cache, marking for cleanup...`);
        guildsToCleanup.push(guildId);
        continue;
      }

      // Fetch channel
      let channel;
      try {
        channel = await guild.channels.fetch(guildConfig.channelId);
      } catch {
        console.log(
          `Channel ${guildConfig.channelId} not found in guild ${guildId}`,
        );
        continue;
      }

      const botMember = guild.members.me;
      const canSendMessages = channel
        .permissionsFor(botMember)
        ?.has(PermissionFlagsBits.SendMessages);
      const canManageRoles = botMember.permissions.has(
        PermissionFlagsBits.ManageRoles,
      );

      // Identify users to announce and users needing role removal
      const toAnnounce = [];
      const toRemoveRole = [];

      for (const userId of Object.keys(guildBirthdays)) {
        const data = guildBirthdays[userId];
        if (!isValidTimezone(data.timezone)) continue;

        const currentDate = getUserCurrentDate(data.timezone);
        if (!currentDate) continue; // Skip if timezone failed

        const { year: currentYear, month: currentMonth, day: currentDay } = currentDate;
        const isUserBirthday = isTodayBirthday(
          data.month,
          data.day,
          data.timezone,
        );

        // CATCH-UP LOGIC: Handle missed birthdays from bot downtime
        // If current year > lastAnnounced and birthday already passed, mark as announced
        const missedBirthday = !isUserBirthday 
          && data.lastAnnounced < currentYear
          && isBirthdayPastThisYear(data.month, data.day, data.timezone);

        if (missedBirthday) {
          console.log(`⚠️ Missed birthday for ${userId} during downtime - marking as announced for ${currentYear}`);
          guildBirthdays[userId].lastAnnounced = currentYear;
          birthdaysChanged = true;
        }

        if (isUserBirthday) {
          // Check if already announced this year
          if (data.lastAnnounced !== currentYear) {
            toAnnounce.push({
              userId,
              data,
              currentYear,
              currentMonth,
              currentDay,
            });
          }
        } else {
          // FIX #1: Downtime-safe role removal using eventual consistency
          // Not their birthday today - if bot added the role, remove it
          // This handles any downtime scenario (no longer depends on "yesterday")
          if (guildConfig.roleId && data.roleAddedByBot === true) {
            toRemoveRole.push(userId);
          }
        }
      }

      if (toAnnounce.length === 0 && toRemoveRole.length === 0) continue;

      // Batch fetch only the members we need
      const allUserIds = [
        ...new Set([...toAnnounce.map((x) => x.userId), ...toRemoveRole]),
      ];

      const fetchMembersBatched = async (ids) => {
        const result = new Map();
        const batchSize = 100;

        for (let i = 0; i < ids.length; i += batchSize) {
          const batch = ids.slice(i, i + batchSize);
          try {
            const fetched = await guild.members.fetch({ user: batch });
            for (const [id, member] of fetched) {
              result.set(id, member);
            }
          } catch (err) {
            console.error(`Failed to fetch members batch:`, err);
            // Fallback: Try individual fetches for this batch
            console.log(`Attempting individual fetches for ${batch.length} members...`);
            for (const id of batch) {
              try {
                const member = await guild.members.fetch(id);
                result.set(id, member);
              } catch (individualErr) {
                // Individual fetch failed - member likely left or was deleted
                console.error(`Failed to fetch member ${id}:`, individualErr.message);
              }
            }
          }
        }

        return result;
      };

      const members = await fetchMembersBatched(allUserIds);

      // Process announcements
      for (const {
        userId,
        data,
        currentYear,
        currentMonth,
        currentDay,
      } of toAnnounce) {
        const member = members.get(userId);
        if (!member) continue;

        let messageSuccess = false;
        let roleAdded = false;

        // Add birthday role if configured
        if (guildConfig.roleId && canManageRoles) {
          try {
            // Fetch fresh role to ensure accurate position check
            const role = await guild.roles
              .fetch(guildConfig.roleId)
              .catch(() => null);
            if (
              role &&
              !role.managed &&
              role.position < botMember.roles.highest.position
            ) {
              await member.roles.add(guildConfig.roleId);
              roleAdded = true;
              guildBirthdays[userId].roleAddedByBot = true;
            }
          } catch (err) {
            console.error(`Failed to add role to ${userId}:`, err.message);
          }
        }

        // Send announcement
        if (canSendMessages) {
          const age = getAge(
            data.year,
            data.month,
            data.day,
            currentYear,
            currentMonth,
            currentDay,
          );

          try {
            await channel.send({
              content: `🎂✨ **Happy Birthday ${member}!** 🥳
${age !== null ? `🎉 You just turned **${age}** today!\\n` : ""}Have an amazing day! 🎈🎁`,
              allowedMentions: { users: [userId] },
            });
            messageSuccess = true;
          } catch (err) {
            console.error(
              `Failed to send birthday message for ${userId}:`,
              err.message,
            );
          }
        }

        // Mark as announced if EITHER message sent OR role added OR no message channel
        // This prevents orphaned roles when message fails but role succeeds
        if (messageSuccess || roleAdded || !canSendMessages) {
          guildBirthdays[userId].lastAnnounced = currentYear;
          birthdaysChanged = true;
        }
      }

      // Process role removals (eventual consistency - remove if not birthday and bot added it)
      for (const userId of toRemoveRole) {
        const member = members.get(userId);

        if (member) {
          if (member.roles.cache.has(guildConfig.roleId)) {
            try {
              await member.roles.remove(guildConfig.roleId);
              guildBirthdays[userId].roleAddedByBot = false;
              birthdaysChanged = true;
            } catch (err) {
              console.error(`Failed to remove role from ${userId}:`, err.message);
            }
          } else {
            // Member doesn't have the role anymore, update our tracking
            if (guildBirthdays[userId].roleAddedByBot !== false) {
              guildBirthdays[userId].roleAddedByBot = false;
              birthdaysChanged = true;
            }
          }
        } else {
          // Member left guild - only update if needed to avoid unnecessary saves
          if (guildBirthdays[userId].roleAddedByBot !== false) {
            guildBirthdays[userId].roleAddedByBot = false;
            birthdaysChanged = true;
          }
        }
      }
    }

    // FIX #2 continued: Cleanup guilds that are no longer accessible
    for (const guildId of guildsToCleanup) {
      if (serverConfigs[guildId]) {
        delete serverConfigs[guildId];
        serverConfigsChanged = true;
      }
      if (birthdays[guildId]) {
        delete birthdays[guildId];
        birthdaysChanged = true;
      }
    }

    // FIX #3: Single save per file OUTSIDE the guild loop
    const savePromises = [];
    if (birthdaysChanged) {
      savePromises.push(saveData(BIRTHDAYS_FILE, birthdays));
    }
    if (serverConfigsChanged) {
      savePromises.push(saveData(SERVERS_FILE, serverConfigs));
    }
    if (savePromises.length > 0) {
      await Promise.all(savePromises);
    }

    console.log(`[${new Date().toISOString()}] Birthday check complete.`);
  } catch (err) {
    console.error(`💀 CRITICAL: Birthday check failed with unexpected error:`, err);
    console.error(`This should never happen. Please report this bug with the error above.`);
    // Don't re-throw - allow cron to continue running for next hour
  }
};

// ---------------- INITIALIZATION ----------------

const bootstrap = async () => {
  console.log("🚀 Starting Birthday Bot...");

  // 1. Recover any temp files from crashed writes
  await recoverTempFiles();

  // 2. Load data
  birthdays = loadData(BIRTHDAYS_FILE);
  serverConfigs = loadData(SERVERS_FILE);

  console.log(
    `📊 Loaded ${Object.keys(birthdays).length} guilds with birthday data`,
  );
  console.log(
    `⚙️ Loaded ${Object.keys(serverConfigs).length} server configurations`,
  );

  // 3. Handle guild removal (cleanup data)
  client.on(Events.GuildDelete, async (guild) => {
    console.log(`Left guild: ${guild.id}`);

    let needsSave = false;
    if (serverConfigs[guild.id]) {
      delete serverConfigs[guild.id];
      needsSave = true;
    }
    if (birthdays[guild.id]) {
      delete birthdays[guild.id];
      needsSave = true;
    }

    // Save both files in a single transaction to avoid race conditions
    if (needsSave) {
      await Promise.all([
        saveData(SERVERS_FILE, serverConfigs),
        saveData(BIRTHDAYS_FILE, birthdays)
      ]);
    }
  });

  // 4. Ready event
  client.once(Events.ClientReady, async () => {
    console.log(`✅ Logged in as ${client.user.tag}`);
    console.log(`📡 Connected to ${client.guilds.cache.size} guilds`);

    // Register slash commands globally with retry logic
    let commandsRegistered = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        console.log(`🔄 Registering commands (attempt ${attempt}/3)...`);
        await rest.put(Routes.applicationCommands(config.clientId), {
          body: commands,
        });
        console.log("✅ Commands registered successfully!");
        commandsRegistered = true;
        break;
      } catch (err) {
        console.error(`❌ Failed to register commands (attempt ${attempt}):`, err.message);
        if (attempt < 3) {
          const delay = Math.pow(2, attempt) * 1000; // 2s, 4s
          console.log(`Retrying in ${delay}ms...`);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }

    if (!commandsRegistered) {
      console.error("💀 CRITICAL: Could not register commands after 3 attempts. Bot may not function correctly.");
    }

    // Set initial presence
    client.user.setPresence({
      activities: [{ name: statuses[0], type: ActivityType.Playing }],
    });

    // Status rotation - update every 5 minutes (conservative frequency)
    setInterval(
      () => {
        statusIndex = (statusIndex + 1) % statuses.length;
        client.user.setPresence({
          activities: [
            { name: statuses[statusIndex], type: ActivityType.Playing },
          ],
        });
      },
      5 * 60 * 1000,
    ); // 5 minutes

    // Schedule birthday checker to run every hour at minute 0
    // This catches birthdays as they start in each timezone
    birthdayCheckerJob = cron.schedule("0 * * * *", checkBirthdays);

    // Run initial check on startup
    await checkBirthdays();
  });

  // 5. Login
  await client.login(config.token);
};

// ---------------- SAFE SAVE HELPERS ----------------

let isSavingOnError = false;
const saveAllDataSafe = async (context) => {
  if (isSavingOnError) return;
  isSavingOnError = true;
  try {
    await Promise.all([
      saveData(BIRTHDAYS_FILE, birthdays),
      saveData(SERVERS_FILE, serverConfigs),
    ]);
    console.log(`✅ Data saved (${context})`);
  } catch (err) {
    console.error(`❌ Failed to save data (${context}):`, err);
  } finally {
    isSavingOnError = false;
  }
};

// Handle graceful shutdown
process.on("SIGINT", async () => {
  console.log("\n🛑 Shutting down...");
  if (birthdayCheckerJob) {
    birthdayCheckerJob.stop();
  }
  await saveAllDataSafe("SIGINT");
  client.destroy();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  console.log("\n🛑 Received SIGTERM...");
  if (birthdayCheckerJob) {
    birthdayCheckerJob.stop();
  }
  await saveAllDataSafe("SIGTERM");
  client.destroy();
  process.exit(0);
});

// Handle uncaught exceptions - save data before crashing
process.on("uncaughtException", async (err) => {
  console.error("❌ Uncaught Exception:", err);
  await saveAllDataSafe("uncaughtException");
  // ALWAYS runs after save attempt
  process.exit(1);
});

process.on("unhandledRejection", (reason, promise) => {
  // Log but don't exit - unhandled rejections are often non-fatal
  // (e.g., Discord API rate limits, network blips)
  console.error("⚠️ Unhandled Rejection at:", promise, "reason:", reason);
  // Attempt a safe save in case this rejection is fatal
  void saveAllDataSafe("unhandledRejection");
});

// Start the bot
bootstrap().catch((err) => {
  console.error("❌ Failed to start bot:", err);
  process.exit(1);
});
