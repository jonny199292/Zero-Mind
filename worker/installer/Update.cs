// Updates. A release is manifest.json (version, sha256 of each file) and manifest.sig, an ECDSA P-256
// signature of it. Only what the key built into this exe signed, and only a newer version, is installed.
// The new exe installs itself over the old one, and the old one comes back if the new one does not start.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace AihubWorker
{
    class Release { public Version Version; public string Sha256; public long Size; public string Source; }

    static class Updater
    {
        const int Max = 200 * 1024 * 1024;

        static string Built(string name)
        {
            using var s = Assembly.GetExecutingAssembly().GetManifestResourceStream(name);
            if (s == null) return null;
            using var r = new StreamReader(s);
            var text = r.ReadToEnd().Trim();
            return text.Length == 0 ? null : text;
        }

        /// <summary>Where releases are: an https address ending in /, or a folder (data\update-source.txt, for trying it).</summary>
        static string Source(Install install)
        {
            var own = Path.Combine(install.Data, "update-source.txt");
            return File.Exists(own) ? File.ReadAllText(own).Trim() : Built("update.url");
        }

        public static bool Possible(Install install) => Built("update.pub") != null && Source(install) != null;

        static byte[] Fetch(string source, string name)
        {
            if (source.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            {
                using var web = new WebClient();
                using var s = web.OpenRead(source.TrimEnd('/') + "/" + name);
                var got = new MemoryStream();
                var buffer = new byte[81920];
                int n;
                while ((n = s.Read(buffer, 0, buffer.Length)) > 0)
                {
                    got.Write(buffer, 0, n);
                    if (got.Length > Max) throw new InvalidDataException(name + " e prea mare");
                }
                return got.ToArray();
            }
            if (source.Contains("://")) throw new InvalidOperationException("Actualizările vin numai prin https.");
            return File.ReadAllBytes(Path.Combine(source, name));
        }

        static byte[] Base64Url(string t) => Convert.FromBase64String(t.Replace('-', '+').Replace('_', '/') + new string('=', (4 - t.Length % 4) % 4));

        /// <summary>The newer release on offer, or null. Throws when what is there was not signed by our key.</summary>
        public static Release Check(Install install)
        {
            var key = Built("update.pub");
            var source = Source(install);
            if (key == null || source == null) return null;
            var manifest = Fetch(source, "manifest.json");
            var signature = Convert.FromBase64String(Encoding.ASCII.GetString(Fetch(source, "manifest.sig")).Trim());
            var parts = key.Split('.');
            using (var ec = ECDsa.Create())
            {
                ec.ImportParameters(new ECParameters { Curve = ECCurve.NamedCurves.nistP256, Q = new ECPoint { X = Base64Url(parts[0]), Y = Base64Url(parts[1]) } });
                if (!ec.VerifyData(manifest, signature, HashAlgorithmName.SHA256))
                    throw new InvalidDataException("Actualizarea nu are semnătura așteptată. Nu o instalez.");
            }
            var m = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(manifest));
            var version = new Version((string)m["version"]);
            if (version <= new Version(Install.Version)) return null;
            var exe = (Dictionary<string, object>)((Dictionary<string, object>)m["files"])["AihubWorker.exe"];
            return new Release { Version = version, Sha256 = (string)exe["sha256"], Size = Convert.ToInt64(exe["size"]), Source = source };
        }

        /// <summary>Fetches the new exe into the update folder and starts it to install itself.</summary>
        public static Process Start(Install install, Release release, bool quiet = false)
        {
            var folder = Path.Combine(install.Dir, "update");
            Directory.CreateDirectory(folder);
            var bytes = Fetch(release.Source, "AihubWorker.exe");
            using (var sha = SHA256.Create())
            {
                var got = BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
                if (got != release.Sha256 || bytes.Length != release.Size) throw new InvalidDataException("Fișierul descărcat nu e cel din lista semnată. Nu îl folosesc.");
            }
            var exe = Path.Combine(folder, "AihubWorker.exe");
            File.WriteAllBytes(exe, bytes);
            return Process.Start(new ProcessStartInfo(exe, "--apply --dir \"" + install.Dir + "\"" + (quiet ? " --quiet" : "")) { UseShellExecute = false });
        }

        static void CopyFolder(string from, string to)
        {
            Directory.CreateDirectory(to);
            foreach (var f in Directory.GetFiles(from)) File.Copy(f, Path.Combine(to, Path.GetFileName(f)), true);
            foreach (var d in Directory.GetDirectories(from)) CopyFolder(d, Path.Combine(to, Path.GetFileName(d)));
        }

        /// <summary>Whether the file can be replaced, waiting a little for a program that is just closing.</summary>
        static bool Free(string file)
        {
            for (var i = 0; i < 60; i++)
            {
                try { using (File.Open(file, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) return true; }
                catch (IOException) { Thread.Sleep(250); }
                catch (UnauthorizedAccessException) { Thread.Sleep(250); }
            }
            return false;
        }

        /// <summary>One step of going back: a failure is written down and the next step still happens.</summary>
        static void Back(Install install, string what, Action step)
        {
            try { step(); }
            catch (Exception e) { install.Note("going back, " + what + ": " + e.Message); }
        }

        /// <summary>Run by the new exe: install over the old one, check that it works, else put the old one back.</summary>
        public static bool Apply(Install install)
        {
            var was = File.ReadAllText(Path.Combine(install.Dir, Install.Marker)).Trim();
            var keep = Path.Combine(install.Dir, "update", "old");
            var app = Path.Combine(install.Dir, "app");
            var node = Path.Combine(install.Dir, "node");
            var running = Path.Combine(install.Data, "running.txt");
            var autostart = install.Autostart;
            Process started = null;
            install.Note("update " + was + " -> " + Install.Version);
            install.StopRunning();
            if (!Free(install.Exe))
            {
                install.Note("update not started: " + install.Exe + " is in use by another copy");
                Process.Start(new ProcessStartInfo(install.Exe, "--dir \"" + install.Dir + "\"") { UseShellExecute = false });
                return false;
            }
            if (Directory.Exists(keep)) Directory.Delete(keep, true);
            Directory.CreateDirectory(keep);
            File.Copy(install.Exe, Path.Combine(keep, "AihubWorker.exe"), true);
            CopyFolder(app, Path.Combine(keep, "app"));
            CopyFolder(node, Path.Combine(keep, "node"));
            try
            {
                install.Run(autostart, line => install.Note(line));
                if (File.Exists(install.Config))
                {
                    var check = Worker.Cli(install, "offer", "--json");
                    if (!check.Ok) throw new InvalidOperationException("worker-ul nou nu pornește: " + check.Text);
                }
                File.Delete(running);
                started = Process.Start(new ProcessStartInfo(install.Exe, "--dir \"" + install.Dir + "\"") { UseShellExecute = false });
                for (var i = 0; i < 180; i++)
                {
                    if (File.Exists(running) && File.ReadAllText(running).Trim() == Install.Version)
                    {
                        install.Note("updated to " + Install.Version);
                        return true;
                    }
                    if (started.HasExited) break;
                    Thread.Sleep(500);
                }
                throw new InvalidOperationException("versiunea nouă nu a ajuns să ruleze");
            }
            catch (Exception e)
            {
                install.Note("update failed, going back to " + was + ": " + e.Message);
                if (started != null && !started.HasExited)
                {
                    try { install.StopRunning(); } catch (InvalidOperationException) { }
                    if (!started.WaitForExit(5000)) started.Kill();
                }
                Back(install, "files", () =>
                {
                    if (Directory.Exists(app)) Directory.Delete(app, true);
                    CopyFolder(Path.Combine(keep, "app"), app);
                });
                Back(install, "node", () => { if (File.ReadAllText(Path.Combine(node, "version.txt")) != File.ReadAllText(Path.Combine(keep, "node", "version.txt"))) CopyFolder(Path.Combine(keep, "node"), node); });
                Back(install, "program", () => { if (Free(install.Exe)) File.Copy(Path.Combine(keep, "AihubWorker.exe"), install.Exe, true); });
                Back(install, "version", () => File.WriteAllText(Path.Combine(install.Dir, Install.Marker), was));
                Back(install, "entry", () => install.Registered(was));
                Process.Start(new ProcessStartInfo(install.Exe, "--dir \"" + install.Dir + "\"") { UseShellExecute = false });
                return false;
            }
        }
    }
}
