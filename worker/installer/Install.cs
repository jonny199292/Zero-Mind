// What installing puts in the folder, and taking it out again. Everything stays in that folder except
// a Start menu shortcut, the entry in "Installed apps" and, only if ticked, the start with Windows.
// No administrator rights.
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Microsoft.Win32;

namespace AihubWorker
{
    class Install
    {
        // the Node.js this version was tested with, and what nodejs.org says its file must be
        public const string NodeVersion = "v26.15.0";
        const string NodeSha256 = "879421a4c4fc4c77a55c8e12ac1e1dadb3c4d4a52292d89d86a853468ba97f53";
        const string NodeName = "node-" + NodeVersion + "-win-x64";
        const string NodeUrl = "https://nodejs.org/dist/" + NodeVersion + "/" + NodeName + ".zip";

        public const string Marker = "installed.txt";
        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\AihubWorker";
        const string Entry = "AihubWorker";

        public static readonly string DefaultDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "aihub-worker");

        public readonly string Dir;
        public Install(string dir) { Dir = dir.TrimEnd('\\'); }

        public string Exe => Path.Combine(Dir, "AihubWorker.exe");
        public string NodeExe => Path.Combine(Dir, "node", "node.exe");
        public string Script => Path.Combine(Dir, "app", "bin", "aihub-worker.js");
        public string Data => Path.Combine(Dir, "data");
        public string Config => Path.Combine(Data, "worker.json");
        public bool IsInstalled => File.Exists(Path.Combine(Dir, Marker)) && File.Exists(NodeExe) && File.Exists(Script);
        public static string Version => Assembly.GetExecutingAssembly().GetName().Version.ToString(3);

        /// <summary>A name for the mutex and events of this folder's copy.</summary>
        public string Name(string what)
        {
            using var sha = SHA256.Create();
            return "AihubWorker-" + what + "-" + BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(Dir.ToLowerInvariant())), 0, 6).Replace("-", "");
        }

        public void Note(string line)
        {
            Directory.CreateDirectory(Dir);
            File.AppendAllText(Path.Combine(Dir, "install.log"), DateTime.Now.ToString("s") + " " + line + Environment.NewLine);
        }

        public void Run(bool autostart, Action<string> say)
        {
            // never into a folder with other things in it: uninstalling deletes the whole folder
            if (Directory.Exists(Dir) && !File.Exists(Path.Combine(Dir, Marker)) && Directory.GetFileSystemEntries(Dir).Length > 0
                && !(Directory.GetFileSystemEntries(Dir).Length == 1 && File.Exists(Path.Combine(Dir, "install.log"))))
                throw new InvalidOperationException("Folderul " + Dir + " nu e gol și nu e al AihubWorker. Alege altul.");
            Directory.CreateDirectory(Dir);
            File.WriteAllText(Path.Combine(Dir, Marker), Version);
            StopRunning();

            say("Copiez fișierele worker-ului…");
            Unpack();
            if (!File.Exists(NodeExe) || NodeHas() != NodeVersion) FetchNode(say);
            var self = Process.GetCurrentProcess().MainModule.FileName;
            if (!string.Equals(Path.GetFullPath(self), Exe, StringComparison.OrdinalIgnoreCase)) File.Copy(self, Exe, true);

            say("Scurtătură în meniul Start…");
            Shortcut();
            Registered(Version);
            Autostart = autostart;

            if (!File.Exists(Config))
            {
                say("Configurez worker-ul…");
                var r = Worker.Cli(this, "init", "--work-dir", Path.Combine(Dir, "work"));
                say(r.Ok ? "Configurat." : "Încă neconfigurat (Tailscale nu e conectat?): " + r.Text);
            }
            say("Instalat în " + Dir);
        }

        void Unpack()
        {
            var app = Path.Combine(Dir, "app");
            if (Directory.Exists(app)) Directory.Delete(app, true);
            using var zip = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip")
                ?? throw new InvalidOperationException("Acest exe a fost compilat fără fișierele worker-ului (folosește installer/build.js).");
            using var archive = new ZipArchive(zip, ZipArchiveMode.Read);
            foreach (var e in archive.Entries)
            {
                var to = Path.GetFullPath(Path.Combine(app, e.FullName));
                if (!to.StartsWith(app + "\\", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("bad path in payload: " + e.FullName);
                Directory.CreateDirectory(Path.GetDirectoryName(to));
                e.ExtractToFile(to, true);
            }
        }

        string NodeHas()
        {
            var file = Path.Combine(Dir, "node", "version.txt");
            return File.Exists(file) ? File.ReadAllText(file).Trim() : null;
        }

        void FetchNode(Action<string> say)
        {
            var folder = Path.Combine(Dir, "node");
            Directory.CreateDirectory(folder);
            var zip = Path.Combine(folder, "node.zip");
            say("Descarc Node.js " + NodeVersion + " de pe nodejs.org (aprox. 35 MB)…");
            using (var web = new WebClient()) web.DownloadFile(NodeUrl, zip);
            using (var sha = SHA256.Create())
            using (var f = File.OpenRead(zip))
            {
                var got = BitConverter.ToString(sha.ComputeHash(f)).Replace("-", "").ToLowerInvariant();
                if (got != NodeSha256) { f.Close(); File.Delete(zip); throw new InvalidDataException("Node.js descărcat nu are amprenta așteptată; nu îl folosesc."); }
            }
            using (var archive = ZipFile.OpenRead(zip))
            {
                foreach (var name in new[] { "node.exe", "LICENSE" })
                    archive.GetEntry(NodeName + "/" + name).ExtractToFile(Path.Combine(folder, name), true);
            }
            File.Delete(zip);
            File.WriteAllText(Path.Combine(folder, "version.txt"), NodeVersion);
        }

        static string StartMenu => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "AihubWorker.lnk");

        void Shortcut()
        {
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            dynamic link = shell.CreateShortcut(StartMenu);
            link.TargetPath = Exe;
            link.Arguments = "--show";
            link.WorkingDirectory = Dir;
            link.Save();
        }

        public void Registered(string version)
        {
            using var k = Registry.CurrentUser.CreateSubKey(UninstallKey);
            k.SetValue("DisplayName", "AihubWorker");
            k.SetValue("DisplayVersion", version);
            k.SetValue("InstallLocation", Dir);
            k.SetValue("UninstallString", "\"" + Exe + "\" --uninstall");
            k.SetValue("NoModify", 1, RegistryValueKind.DWord);
            k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
        }

        public bool Autostart
        {
            get
            {
                using var k = Registry.CurrentUser.OpenSubKey(RunKey);
                return (k?.GetValue(Entry) as string)?.IndexOf(Exe, StringComparison.OrdinalIgnoreCase) >= 0;
            }
            set
            {
                using var k = Registry.CurrentUser.CreateSubKey(RunKey);
                if (value) k.SetValue(Entry, "\"" + Exe + "\"");
                else if (Autostart) k.DeleteValue(Entry, false);
            }
        }

        /// <summary>Asks the copy running from this folder to close, and waits for it.</summary>
        public void StopRunning()
        {
            if (!EventWaitHandle.TryOpenExisting(Name("quit"), out var quit)) return;
            using (quit) quit.Set();
            for (var i = 0; i < 100; i++)
            {
                if (!Mutex.TryOpenExisting(Name("run"), out var m)) return;
                m.Dispose();
                Thread.Sleep(100);
            }
            throw new InvalidOperationException("AihubWorker încă rulează: închide-l din pictograma de lângă ceas și încearcă din nou.");
        }

        public void Uninstall()
        {
            if (!File.Exists(Path.Combine(Dir, Marker))) throw new InvalidOperationException("În " + Dir + " nu e nimic instalat de AihubWorker.");
            StopRunning();
            Autostart = false;
            // the shortcut and the entry go only if they are this copy's
            using (var k = Registry.CurrentUser.OpenSubKey(UninstallKey))
            {
                var ours = string.Equals(k?.GetValue("InstallLocation") as string, Dir, StringComparison.OrdinalIgnoreCase);
                k?.Close();
                if (ours)
                {
                    Registry.CurrentUser.DeleteSubKeyTree(UninstallKey, false);
                    File.Delete(StartMenu);
                }
            }
            var self = Process.GetCurrentProcess().MainModule.FileName;
            if (self.StartsWith(Dir + "\\", StringComparison.OrdinalIgnoreCase))
            {
                // a program cannot delete itself: cmd does it a moment after this one ends
                Process.Start(new ProcessStartInfo("cmd.exe", "/d /c ping -n 4 127.0.0.1 >nul & rmdir /s /q \"" + Dir + "\"")
                {
                    CreateNoWindow = true, UseShellExecute = false, WorkingDirectory = Path.GetTempPath(),
                });
            }
            else Directory.Delete(Dir, true);
        }
    }
}
