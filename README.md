# NVIDIA SMI

Monitor da GPU NVIDIA para o desktop Tribo OS. Usa o executável nativo instalado com o driver. A cada dois segundos, exibe temperatura, utilização, VRAM, potência, ventoinha e os PIDs que o driver informou. O log da janela reúne as leituras e ações observadas nesta sessão.

O painel de encerramento requer o serviço local de processos NVIDIA do sistema-base. A confirmação abre na origem do desktop. Ela revalida o PID, a identidade do processo e a presença na GPU. Para outra conta, exige autorização de administrador. A senha fica no painel do sistema. O encerramento comum usa SIGTERM e a opção de força usa SIGKILL. Processos protegidos do desktop ficam indisponíveis para encerramento.

O aplicativo é distribuído no catálogo assinado da Loja, na seção Drivers.

Atividade da GPU e ocupação da VRAM são exibidas separadamente. A lista distingue PIDs informados pelo driver, processos com dispositivos NVIDIA abertos e o Xorg associado à saída NVIDIA. Um dispositivo aberto não atribui porcentagem ou consumo de VRAM ao processo. O serviço local do sistema-base amplia a visibilidade sobre processos de outras contas.
