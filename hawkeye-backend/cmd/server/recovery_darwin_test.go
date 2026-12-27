package main

import (
	"crypto/tls"
	"crypto/x509"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

// The production binary and the system keychain never load this trust root.
// Go on Darwin uses platform trust instead of the Linux SSL_CERT_FILE path.
func TestLoopbackRecovery(t *testing.T) {
	if os.Getenv("HAWKEYE_MAC_FIXTURE") != "1" {
		t.Skip("only in the disposable Mac recovery subprocess")
	}
	wd, err := os.Getwd()
	root := filepath.Dir(wd)
	if err != nil || filepath.Base(wd) != "recovery" ||
		os.Getenv("HAWKEYE_DSN") != "root@unix("+root+"/sql.sock)/stage_ci?parseTime=true&loc=UTC" ||
		os.Getenv("HAWKEYE_ADDR") != "127.0.0.1:18081" || os.Getenv("HAWKEYE_MOBILE_ADDR") != "" {
		t.Fatal("expected disposable recovery server")
	}
	pool := x509.NewCertPool()
	cert, err := os.ReadFile(filepath.Join(root, "cert.pem"))
	if err != nil || !pool.AppendCertsFromPEM(cert) {
		t.Fatal("expected fixture certificate")
	}
	http.DefaultTransport = &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool}}
	main()
}
