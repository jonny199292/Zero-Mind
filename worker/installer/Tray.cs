// The icon next to the clock and its window: who asks to connect, who may, what is offered, the log.
// The worker runs as long as this does.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net.NetworkInformation;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace AihubWorker
{
    class Tray : ApplicationContext
    {
        readonly Install install;
        readonly Worker worker;
        readonly NotifyIcon icon;
        readonly Window window;
        readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 3000 };
        readonly HashSet<string> seen = new HashSet<string>();
        readonly Icon on = Dot(Color.LimeGreen), paused = Dot(Color.Orange), off = Dot(Color.Gray);
        readonly MenuItem pauseItem, pauseNowItem;
        readonly EventWaitHandle quit, show;
        DateTime startedAt = DateTime.MinValue;
        bool configuring, isPaused, leaving, reported, checking, busy;
        DateTime checkedAt = DateTime.Now - TimeSpan.FromDays(1) + TimeSpan.FromSeconds(30);
        Release offered;

        public Tray(Install install, bool open)
        {
            this.install = install;
            worker = new Worker(install);
            window = new Window(install, this);
            _ = window.Handle; // made now, so other threads can post to it before it is first shown

            var menu = new ContextMenu();
            menu.MenuItems.Add("Deschide", (s, e) => Open(0));
            pauseItem = menu.MenuItems.Add("Pauză", (s, e) => TogglePause());
            pauseNowItem = menu.MenuItems.Add("Pauză acum (taie împrumuturile)", (s, e) => Try(() => worker.Ask("POST", "/pause", new { now = true })));
            if (Updater.Possible(install)) menu.MenuItems.Add("Caută actualizări", (s, e) => CheckUpdates(true));
            menu.MenuItems.Add("-");
            menu.MenuItems.Add("Ieșire", (s, e) => Leave());
            icon = new NotifyIcon { Icon = off, Text = "AihubWorker", ContextMenu = menu, Visible = true };
            icon.DoubleClick += (s, e) => Open(0);
            icon.BalloonTipClicked += (s, e) => Open(0);

            quit = new EventWaitHandle(false, EventResetMode.AutoReset, install.Name("quit"));
            show = new EventWaitHandle(false, EventResetMode.AutoReset, install.Name("show"));
            ThreadPool.RegisterWaitForSingleObject(quit, (s, t) => window.BeginInvoke((Action)Leave), null, -1, true);
            ThreadPool.RegisterWaitForSingleObject(show, (s, t) => window.BeginInvoke((Action)(() => Open(0))), null, -1, false);

            timer.Tick += (s, e) => Tick();
            timer.Start();
            Tick();
            if (open) Open(0);
        }

        public Worker Worker => worker;

        public void Open(int tab)
        {
            window.Show();
            window.WindowState = FormWindowState.Normal;
            window.Tab = tab;
            window.Activate();
            window.ReadOffers();
            Tick();
        }

        public void Leave()
        {
            if (leaving) return;
            leaving = true;
            timer.Stop();
            icon.Visible = false;
            worker.Stop();
            window.Dispose();
            ExitThread();
        }

        public bool AutoUpdate
        {
            get => File.Exists(Path.Combine(install.Data, "auto-update"));
            set
            {
                var flag = Path.Combine(install.Data, "auto-update");
                if (value) File.WriteAllText(flag, "");
                else File.Delete(flag);
            }
        }

        /// <summary>Asks for a newer release; asked: the user pressed the button, so say what was found.</summary>
        public async void CheckUpdates(bool asked)
        {
            if (checking) return;
            checking = true;
            checkedAt = DateTime.Now;
            try
            {
                offered = await Task.Run(() => Updater.Check(install));
                window.Offer(offered?.Version.ToString(3));
                if (offered == null) { if (asked) MessageBox.Show("Ai cea mai nouă versiune (" + Install.Version + ").", "AihubWorker"); }
                else if (AutoUpdate && !busy) ApplyUpdate(false);
                else icon.ShowBalloonTip(15000, "Actualizare", "Există versiunea " + offered.Version.ToString(3) + ". Deschide fereastra ca să o instalezi.", ToolTipIcon.Info);
            }
            catch (Exception e)
            {
                install.Note("update check: " + e.Message);
                if (asked) MessageBox.Show(e.Message, "AihubWorker", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            checking = false;
        }

        public async void ApplyUpdate(bool asked)
        {
            var release = offered;
            if (release == null) return;
            if (asked && MessageBox.Show("Instalez versiunea " + release.Version.ToString(3) + "? Worker-ul se oprește câteva secunde.", "Actualizare",
                MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
            offered = null;
            window.Offer(null);
            try { (await Task.Run(() => Updater.Start(install, release))).Dispose(); } // the new exe closes this one
            catch (Exception e)
            {
                install.Note("update: " + e.Message);
                MessageBox.Show(e.Message, "AihubWorker", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        /// <summary>Joins the network of whoever sent the invitation (a one-off Tailscale key).</summary>
        public async void UseInvite(string key)
        {
            key = (key ?? "").Trim();
            if (!Regex.IsMatch(key, "^tskey-auth-[A-Za-z0-9_-]+$")) { MessageBox.Show("Invitația începe cu tskey-auth-.", "AihubWorker"); return; }
            var file = Path.Combine(install.Data, "invite.tmp");
            string error = null;
            try
            {
                Directory.CreateDirectory(install.Data);
                File.WriteAllText(file, key);
                // the key goes in a file, not on the command line where other programs could read it
                error = await Task.Run(() =>
                {
                    using var p = Process.Start(new ProcessStartInfo(TailscaleExe, "up --auth-key=\"file:" + file + "\" --timeout=30s")
                    { UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true, RedirectStandardOutput = true });
                    var said = p.StandardError.ReadToEndAsync();
                    p.StandardOutput.ReadToEnd();
                    p.WaitForExit();
                    return p.ExitCode == 0 ? null : said.Result.Trim();
                });
            }
            catch (Exception e) { error = e.Message; }
            finally { File.Delete(file); }
            install.Note(error == null ? "joined with an invitation" : "invitation: " + error);
            MessageBox.Show(error == null ? "Gata, ești în rețea." : "Tailscale nu a primit invitația:\r\n" + error, "AihubWorker");
            Tick();
        }

        public void TogglePause() => Try(() => worker.Ask("POST", isPaused ? "/resume" : "/pause", new { now = false }));

        /// <summary>Starts the worker again, to read a changed worker.json.</summary>
        public void Restart()
        {
            worker.Stop();
            startedAt = DateTime.MinValue;
            Tick();
        }

        public void Try(Action a)
        {
            try { a(); }
            catch (Exception e) { MessageBox.Show(e.Message, "AihubWorker", MessageBoxButtons.OK, MessageBoxIcon.Warning); }
            Tick();
        }

        public static string TailscaleExe => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Tailscale", "tailscale.exe");

        static bool Connected() => NetworkInterface.GetAllNetworkInterfaces()
            .Where(n => n.OperationalStatus == OperationalStatus.Up)
            .SelectMany(n => n.GetIPProperties().UnicastAddresses)
            .Select(a => a.Address.GetAddressBytes())
            .Any(b => b.Length == 4 && b[0] == 100 && b[1] >= 64 && b[1] <= 127);

        void Tick()
        {
            if (leaving) return;
            var missing = !File.Exists(TailscaleExe);
            var connected = Connected();
            var trouble = missing ? "Tailscale nu e instalat: fără el nimeni nu te găsește."
                : !connected ? "Tailscale nu e conectat: deschide-l și intră în cont." : null;

            // once a day, and soon after starting
            if (DateTime.Now - checkedAt > TimeSpan.FromDays(1) && Updater.Possible(install)) CheckUpdates(false);

            if (!File.Exists(install.Config))
            {
                Report();
                if (connected && !configuring) Configure();
                Status(trouble ?? "Configurez worker-ul…", off, missing, false);
                return;
            }
            // a worker that stopped is started again, not more often than every 10 s
            if (!worker.Running && DateTime.Now - startedAt > TimeSpan.FromSeconds(10))
            {
                startedAt = DateTime.Now;
                try { worker.Start(); } catch (Exception e) { Status(e.Message, off, missing, false); return; }
            }
            try
            {
                var state = worker.Ask("GET", "/state");
                busy = Convert.ToInt32(state["busy"]) > 0;
                Report();
                isPaused = Convert.ToBoolean(state["paused"]);
                var requests = Rows(worker.Ask("GET", "/requests"), "requests");
                var fresh = requests.Where(r => seen.Add((string)r["id"])).ToList();
                if (fresh.Count > 0)
                    icon.ShowBalloonTip(15000, "Cerere de conectare", fresh[0]["name"] + " (" + fresh[0]["login"] + "), cod " + fresh[0]["code"], ToolTipIcon.Info);
                var line = (isPaused ? "În pauză" : "Pornit") + " · " + state["listen"] + ":" + state["port"] +
                    (Convert.ToInt32(state["busy"]) > 0 ? " · lucrează" : "") + (requests.Count == 0 ? "" : requests.Count == 1 ? " · o cerere în așteptare" : " · " + requests.Count + " cereri în așteptare");
                Status(trouble ?? line, isPaused ? paused : on, missing, true);
                if (window.Visible) window.Fill(requests, Rows(worker.Ask("GET", "/peers"), "peers"), Rows(worker.Ask("GET", "/log"), "lines"));
            }
            catch (Exception)
            {
                if (!connected) Report(); // no address to listen on: not the program's fault
                var last = worker.LastWords.Split('\n').LastOrDefault(l => l.Trim().Length > 0);
                var starting = worker.Running && DateTime.Now - startedAt < TimeSpan.FromSeconds(15);
                Status(trouble ?? (starting ? "Pornește…" : "Worker-ul nu răspunde" + (last == null ? "" : ": " + last.Trim())), off, missing, false);
            }
        }

        // tells an update that is waiting that this version does run
        void Report()
        {
            if (reported) return;
            Directory.CreateDirectory(install.Data);
            File.WriteAllText(Path.Combine(install.Data, "running.txt"), Install.Version);
            reported = true;
        }

        static List<Dictionary<string, object>> Rows(Dictionary<string, object> answer, string key) =>
            ((IEnumerable)answer[key]).Cast<Dictionary<string, object>>().ToList();

        void Status(string line, Icon which, bool tailscaleMissing, bool up)
        {
            icon.Icon = which;
            var tip = "AihubWorker: " + line;
            icon.Text = tip.Length > 63 ? tip.Substring(0, 62) + "…" : tip;
            pauseItem.Text = isPaused ? "Reia" : "Pauză";
            pauseItem.Enabled = pauseNowItem.Enabled = up;
            window.Status(line, tailscaleMissing, !tailscaleMissing && !Connected(), up, isPaused);
        }

        async void Configure()
        {
            configuring = true;
            var r = await Task.Run(() => Worker.Cli(install, "init", "--work-dir", Path.Combine(install.Dir, "work")));
            install.Note(r.Ok ? "configured" : "init: " + r.Text);
            // tried again later if it failed
            await Task.Delay(r.Ok ? 0 : 20000);
            configuring = false;
        }

        static Icon Dot(Color color)
        {
            using var b = new Bitmap(32, 32);
            using (var g = Graphics.FromImage(b))
            {
                g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                g.FillEllipse(new SolidBrush(Color.FromArgb(32, 36, 48)), 1, 1, 30, 30);
                g.FillEllipse(new SolidBrush(color), 8, 8, 16, 16);
            }
            return Icon.FromHandle(b.GetHicon());
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) { worker.Dispose(); icon.Dispose(); quit.Dispose(); show.Dispose(); timer.Dispose(); }
            base.Dispose(disposing);
        }
    }
}
