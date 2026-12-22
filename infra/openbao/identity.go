// Mint a fresh TLS key inside the vault. Each client can authenticate this
// public key using its own independent Blueprint-generated pin secret.
package main

import (
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"math/big"
	"os"
	"time"
)

func must(err error) {
	if err != nil {
		panic("vault TLS initialization failed")
	}
}
func main() {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	must(err)
	der, err := x509.MarshalPKIXPublicKey(pub)
	must(err)
	cert := x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), DNSNames: []string{"render-bots-vault"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().AddDate(2, 0, 0), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	for _, name := range []string{"BOT_VAULT_WEB_PIN", "BOT_VAULT_WORKER_PIN"} {
		secret := os.Getenv(name)
		if len(secret) < 32 {
			panic("missing vault TLS pin")
		}
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write(der)
		pin := hex.EncodeToString(mac.Sum(nil))
		cert.DNSNames = append(cert.DNSNames, pin[:32]+"."+pin[32:]+".invalid")
	}
	encoded, err := x509.CreateCertificate(rand.Reader, &cert, &cert, pub, priv)
	must(err)
	key, err := x509.MarshalPKCS8PrivateKey(priv)
	must(err)
	must(os.WriteFile("tls.key", pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: key}), 0600))
	must(os.WriteFile("tls.crt", pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: encoded}), 0600))
}
